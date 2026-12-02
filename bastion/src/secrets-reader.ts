import path from "path";
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { readUserFile, writeUserFileAtomic, type FileOwner } from "./user-files";

// Mirrors the AES-256-GCM format in src/lib/integrations/secrets/crypto.ts.
// The bastion runs outside the BOS container so it can't import that module;
// this standalone copy reads the same on-disk format.

interface Sealed {
  iv: string;
  ciphertext: string;
  tag: string;
}

interface OnDisk {
  version: 1;
  entries: Record<string, Sealed>;
}

function toB64Url(b: Buffer): string {
  return b.toString("base64url");
}

function fromB64Url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

function aesDecrypt(sealed: Sealed, key: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", key, fromB64Url(sealed.iv));
  decipher.setAuthTag(fromB64Url(sealed.tag));
  return Buffer.concat([decipher.update(fromB64Url(sealed.ciphertext)), decipher.final()]).toString("utf8");
}

function aesEncrypt(plaintext: string, key: Buffer): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { iv: toB64Url(iv), ciphertext: toB64Url(enc), tag: toB64Url(cipher.getAuthTag()) };
}

const KEY_FILE = ".integrations-key";
const SECRETS_FILE = "integrations/secrets.json";

// Every read and write below goes through ./user-files: the Bastion is root and
// the data dir is the user's, so a link there — to another user's key and
// store, say — is refused, never followed (tests/bastion/user-data-no-follow.test.ts).

/** The store's key, or null when BOS never made one. A key of the wrong size
 *  is an error naming it, as it is in BOS (src/lib/integrations/secrets/keyfile.ts). */
function loadKey(dataDir: string): Buffer | null {
  const buf = readUserFile(dataDir, KEY_FILE);
  if (buf === undefined) return null;
  if (buf.length !== 32) {
    throw new Error(`${path.join(dataDir, KEY_FILE)} has ${buf.length} bytes, expected 32`);
  }
  return buf;
}

/** The store, or null when there is none. A file that is not JSON or not a
 *  version-1 store is an ERROR naming it, as in BOS's SecretsStore: read as
 *  "no store", the update reported "no credential", and the refresh wrote its
 *  one entry over every credential the user had. */
function loadDisk(dataDir: string): OnDisk | null {
  const file = path.join(dataDir, SECRETS_FILE);
  const raw = readUserFile(dataDir, SECRETS_FILE);
  if (raw === undefined) return null;
  let parsed: OnDisk;
  try {
    parsed = JSON.parse(raw.toString("utf8")) as OnDisk;
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (parsed?.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null || Array.isArray(parsed.entries)) {
    throw new Error(`${file} is damaged (not a version-1 store of entries)`);
  }
  return parsed;
}

function getDecrypted<T>(dataDir: string, storeKey: string): T | null {
  const key = loadKey(dataDir);
  const disk = loadDisk(dataDir);
  if (!key || !disk) return null;
  const sealed = disk.entries[storeKey];
  if (!sealed) return null;
  try {
    return JSON.parse(aesDecrypt(sealed, key)) as T;
  } catch (err) {
    // A stored entry that will not decrypt is damage, not "no credential".
    throw new Error(`the stored credential '${storeKey}' could not be decrypted: ${(err as Error).message}`);
  }
}

/** Encrypt `value` and persist it at `storeKey`, matching BOS's SecretsStore
 *  on-disk format exactly (same file, atomic temp+rename, 0600) — and owned by
 *  the container's account, so BOS can still read its own store afterwards. */
function setEncrypted(dataDir: string, storeKey: string, value: unknown, owner: FileOwner): boolean {
  const key = loadKey(dataDir);
  if (!key) return false;
  const disk = loadDisk(dataDir) ?? { version: 1, entries: {} };
  disk.entries[storeKey] = aesEncrypt(JSON.stringify(value), key);
  writeUserFileAtomic(dataDir, SECRETS_FILE, JSON.stringify(disk, null, 2), { owner, mode: 0o600 });
  return true;
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface RemoteToken {
  token: string;
  /** Epoch millis when this token expires, if known (oauth only). */
  expiresAt?: number;
}

/**
 * Resolve the HTTPS token for a git remote.
 * Returns null if the remote uses SSH auth or has no stored credential.
 *
 * authType "token"  → key "git_remote:token:<remoteName>"  → { token }
 * authType "oauth"  → key "git_remote:oauth:<provider>"     → { access_token, expires_at? }
 *
 * Note: this does NOT refresh an expiring/expired OAuth token — neither does
 * BOS's own src/lib/gitops/auth.ts resolveAuth(). Caller should surface
 * expiresAt so a rejected fetch is diagnosable instead of guessed at.
 */
export function resolveRemoteToken(
  dataDir: string,
  remoteName: string,
  authType: "token" | "oauth" | "ssh" | undefined,
  provider?: string,
): RemoteToken | null {
  if (!authType || authType === "ssh") return null;

  if (authType === "oauth") {
    if (!provider) return null;
    const data = getDecrypted<{ access_token: string; expires_at?: number }>(dataDir, `git_remote:oauth:${provider}`);
    return data?.access_token ? { token: data.access_token, expiresAt: data.expires_at } : null;
  }

  // token
  const data = getDecrypted<{ token: string }>(dataDir, `git_remote:token:${remoteName}`);
  return data?.token ? { token: data.token } : null;
}

// ── OAuth refresh ─────────────────────────────────────────────────────────────
//
// Mirrors src/lib/gitops/auth.ts's refreshProviderOAuthToken. Duplicated here
// (rather than imported) because the bastion runs outside the BOS container
// and must work even when BOS isn't running — the whole point of "Update
// Source" recovering a container that won't start.

interface GitProviderClientCreds {
  clientId: string;
  clientSecret: string;
  instanceUrl?: string;
}

function resolveOAuthTokenUrl(providerId: string, instanceUrl?: string): string | null {
  if (providerId === "github") return "https://github.com/login/oauth/access_token";
  if (providerId === "gitlab") {
    const base = (instanceUrl?.trim() || "https://gitlab.com").replace(/\/$/, "");
    return `${base}/oauth/token`;
  }
  return null;
}

export interface OAuthRefreshResult {
  ok: boolean;
  accessToken?: string;
  error?: string;
  /** True when the refresh token itself is dead — reconnect required in BOS. */
  reconnectRequired?: boolean;
}

/**
 * Refresh a git-remotes OAuth access token using its stored refresh_token.
 * No-op failure (reconnectRequired: true) when there's no refresh_token on
 * file — the normal case for a GitHub OAuth App without token expiration
 * enabled, where the access_token simply never expires.
 *
 * `owner` is the container's account (containerOwner): the rotated store is
 * written as that account's file, never root's — the container is still
 * running when this is called, and BOS must keep reading its own secrets.
 */
export async function refreshOAuthToken(dataDir: string, providerId: string, owner: FileOwner): Promise<OAuthRefreshResult> {
  const stored = getDecrypted<{ access_token: string; expires_at?: number; refresh_token?: string }>(
    dataDir,
    `git_remote:oauth:${providerId}`,
  );
  if (!stored?.refresh_token) {
    return { ok: false, error: "No refresh token on file — reconnect required.", reconnectRequired: true };
  }

  const creds = getDecrypted<GitProviderClientCreds>(dataDir, `git_remote_oauth:${providerId}:client`);
  if (!creds?.clientId || !creds?.clientSecret) {
    return { ok: false, error: `No OAuth client credentials configured for '${providerId}'.` };
  }

  const tokenUrl = resolveOAuthTokenUrl(providerId, creds.instanceUrl);
  if (!tokenUrl) return { ok: false, error: `Unknown OAuth provider '${providerId}'.` };

  let res: Response;
  try {
    res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refresh_token,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      }).toString(),
    });
  } catch (e) {
    return { ok: false, error: `Refresh request failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  // A body that is not JSON is the provider's answer too (an HTML error page,
  // a proxy's) — reported with the status, never read as an empty success.
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, error: `Provider answered HTTP ${res.status} with a body that is not JSON (${(err as Error).message}): ${text.slice(0, 200)}` };
  }
  if (!res.ok) {
    const desc = (body.error_description as string) ?? (body.error as string) ?? `HTTP ${res.status}`;
    return { ok: false, error: desc, reconnectRequired: body.error === "invalid_grant" };
  }

  const accessToken = body.access_token as string | undefined;
  if (!accessToken) return { ok: false, error: "Provider did not return access_token on refresh." };
  const expiresIn = body.expires_in as number | undefined;
  // GitLab rotates the refresh token on every use — always persist whatever
  // the response sends, falling back to the old one if it sent none.
  const newRefreshToken = (body.refresh_token as string | undefined) ?? stored.refresh_token;

  const wrote = setEncrypted(dataDir, `git_remote:oauth:${providerId}`, {
    access_token: accessToken,
    refresh_token: newRefreshToken,
    ...(typeof expiresIn === "number" ? { expires_at: Date.now() + expiresIn * 1000 } : {}),
  }, owner);
  if (!wrote) return { ok: false, error: "Could not persist refreshed token (missing encryption key)." };

  return { ok: true, accessToken };
}

// ── Credential for git ────────────────────────────────────────────────────────

/**
 * The git `-c` args and environment that hand `token` to git for one fetch.
 *
 * The helper is an inline shell snippet, so nothing is written anywhere: the
 * Bastion used to write and chmod a helper script in the user's
 * `data/.git-cred/` — as root, following any link there — and git then ran it
 * as root (tests/bastion/user-git-sandbox.test.ts). The token itself travels
 * only in the environment of the git process (in the user's sandbox), never on
 * a command line. `credential.helper=` first clears any helper the
 * checkout's own config names.
 */
export function buildGitCredential(token: string): { args: string[]; env: Record<string, string> } {
  const helper =
    '!f() { test "$1" = get || exit 0; ' +
    'echo "username=${BOS_GIT_CRED_USERNAME:-oauth2}"; echo "password=${BOS_GIT_CRED_PASSWORD}"; }; f';
  return {
    args: ["-c", "credential.helper=", "-c", `credential.helper=${helper}`],
    env: { BOS_GIT_CRED_USERNAME: "oauth2", BOS_GIT_CRED_PASSWORD: token },
  };
}
