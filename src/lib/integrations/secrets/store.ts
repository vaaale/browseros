import "server-only";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
// The rule that decides a value is a secret by its key's name (004 FR-005).
import { secretStrings } from "../../../../tools/supervisor/redact.cjs";
import { ensureIntegrationsRoot, secretsFile } from "../paths";
import { loadOrCreateKey } from "./keyfile";
import { decrypt, encrypt, type Sealed } from "./crypto";

// SecretsStore — encrypted key/value store keyed by "<integrationId>:<name>".
// Values are arbitrary JSON-serialisable payloads (typically OAuthTokens or
// client_secrets records). File layout is a JSON blob where each key maps to
// a sealed envelope; the plaintext value is JSON-stringified before encryption.
//
// Concurrency: an in-process mutex serialises the read-modify-write cycle so
// two parallel `set(...)` calls with different keys don't clobber each other.
// This is safe because BOS runs as a single Node process; the file itself is
// written via writeFileAtomic (temp + rename) for crash safety.

type StoredKey = `${string}:${string}`;

/**
 * Minimal OAuth "app" credentials — the client id + secret a user copies from
 * a provider's developer console (GitHub OAuth App, GitLab application, …).
 * Unlike Google's `client_secrets.json` (see gsuite/client-secrets.ts), most
 * providers only hand out these two fields; the authorization/token URLs come
 * from the provider manifest, not the user. Persisted under the
 * `git_remote_oauth:<providerId>:client` key so the git-remote OAuth flow can
 * read the same record (see src/app/api/git-remotes/oauth/*).
 */
export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
  /**
   * Base URL of a self-hosted provider instance (e.g. a private GitLab at
   * `https://gitlab.example.com`). Optional — omitted for cloud providers
   * (github.com, gitlab.com), where the authorization/token URLs come from the
   * provider manifest.
   */
  instanceUrl?: string;
}

interface OnDisk {
  version: 1;
  entries: Record<StoredKey, Sealed>;
}

function emptyOnDisk(): OnDisk {
  return { version: 1, entries: {} };
}

function makeKey(integrationId: string, name: string): StoredKey {
  if (integrationId.includes(":")) throw new Error(`integrationId cannot contain ":": ${integrationId}`);
  return `${integrationId}:${name}` as StoredKey;
}

/** The plain key names this store's writers keep a secret under (see
 *  `secretValues`). */
const SECRET_NAMES = ["keyData", "value", "verifier", "primary", "previous"];

class Mutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve();
    }
    return new Promise((res) => this.queue.push(res));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

export class SecretsStore {
  private readonly mutex = new Mutex();

  /** No file is no secrets. A file that cannot be read, is not JSON or is
   *  not this store's shape is an ERROR naming it: read as empty, the next
   *  `set` wrote its one entry over every credential the user had. */
  private async readAll(): Promise<OnDisk> {
    const parsed = (await readJsonFile(secretsFile(), "encrypted secrets file integrations/secrets.json")) as OnDisk | undefined;
    if (parsed === undefined) return emptyOnDisk();
    if (parsed?.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null || Array.isArray(parsed.entries)) {
      throw new Error("encrypted secrets file integrations/secrets.json is damaged (not a version-1 store of entries)");
    }
    return parsed;
  }

  private async writeAll(data: OnDisk): Promise<void> {
    await ensureIntegrationsRoot();
    // Owner-only from its first byte (the temp file is created so).
    await writeFileAtomic(secretsFile(), JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  async set<T>(integrationId: string, name: string, value: T): Promise<void> {
    const key = makeKey(integrationId, name);
    const cryptoKey = await loadOrCreateKey();
    await this.mutex.run(async () => {
      const disk = await this.readAll();
      disk.entries[key] = encrypt(JSON.stringify(value), cryptoKey);
      await this.writeAll(disk);
    });
  }

  async get<T>(integrationId: string, name: string): Promise<T | null> {
    const key = makeKey(integrationId, name);
    const cryptoKey = await loadOrCreateKey();
    const disk = await this.readAll();
    const sealed = disk.entries[key];
    if (!sealed) return null;
    return JSON.parse(decrypt(sealed, cryptoKey)) as T;
  }

  async delete(integrationId: string, name: string): Promise<void> {
    const key = makeKey(integrationId, name);
    await this.mutex.run(async () => {
      const disk = await this.readAll();
      if (key in disk.entries) {
        delete disk.entries[key];
        await this.writeAll(disk);
      }
    });
  }

  /**
   * Persist an OAuth provider's client credentials (client id + secret) under
   * the canonical `git_remote_oauth:<providerId>:client` key. Shared by the
   * integrations credentials route and the git-remote OAuth start/callback
   * routes so there is a single source of truth for the on-disk shape.
   */
  async setGitProviderCredentials(providerId: string, creds: OAuthClientCredentials): Promise<void> {
    await this.set("git_remote_oauth", `${providerId}:client`, creds);
  }

  /** Read the OAuth client credentials for a provider, or `null` if unset. */
  async getGitProviderCredentials(providerId: string): Promise<OAuthClientCredentials | null> {
    return this.get<OAuthClientCredentials>("git_remote_oauth", `${providerId}:client`);
  }

  /** Every secret value the store holds, for the log's redaction of held
   *  secrets (src/lib/config/secret-values.ts) — never to be written anywhere.
   *  A value counts when its key's name marks it a secret (`access_token`,
   *  `client_secret`, `token`, `passphrase`, …: redact.cjs's rule) or is one of
   *  the plain names this store's writers keep a secret under: `keyData` (an
   *  SSH key), `value` (Telegram's API hash and session), `verifier` (a
   *  pending OAuth flow's PKCE verifier), `primary`/`previous` (a webhook's
   *  signing secrets). Scopes, client ids and URLs beside them are not.
   *  `service-secrets` entries hold only a salted hash of each headless-client
   *  secret — the raw value is never kept, so there is nothing to redact.
   *  An entry that cannot be decrypted is named in `failures`; the others
   *  still count. */
  async secretValues(): Promise<{ values: string[]; failures: string[] }> {
    const disk = await this.readAll();
    const keys = Object.keys(disk.entries) as StoredKey[];
    if (keys.length === 0) return { values: [], failures: [] };
    const cryptoKey = await loadOrCreateKey();
    const values: string[] = [];
    const failures: string[] = [];
    for (const key of keys) {
      let value: unknown;
      try {
        value = JSON.parse(decrypt(disk.entries[key], cryptoKey));
      } catch (err) {
        failures.push(`${key}: ${(err as Error).message}`);
        continue;
      }
      values.push(...secretStrings(value, SECRET_NAMES));
    }
    return { values, failures };
  }

  /** Return the `name` portion of every key owned by `integrationId`. */
  async listKeys(integrationId: string): Promise<string[]> {
    const disk = await this.readAll();
    const prefix = `${integrationId}:`;
    return Object.keys(disk.entries)
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  }
}

let singleton: SecretsStore | undefined;

export function getSecretsStore(): SecretsStore {
  if (!singleton) singleton = new SecretsStore();
  return singleton;
}
