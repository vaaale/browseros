import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { dataDir } from "@/os/data-dir";
import { getSecretsStore } from "@/lib/integrations/secrets/store";
import { getOAuthProvider, getGitLabAuthUrls } from "@/lib/integrations/oauth/providers";
import { gitLogger } from "./logging";
import { testConnection, type GitError } from "./git-ops";
import { getProviderOAuthToken, setProviderOAuthToken, getRemoteToken, getRemoteSshKey, type StoredOAuthToken } from "./git-credential-helper";
import { readRemoteConfigs, updateRemoteConfig } from "./remote-config";
import { remoteHost } from "./remote-url";
import { execFile as execFileAsync } from "@/lib/process";
import { parseJsonOrUndefined } from "@/lib/safe-parse";


// Auth resolution for git operations. Reads credentials from SecretsStore
// and configures git auth env / URL-embedded tokens.

export type AuthType = "oauth" | "token" | "ssh";

export interface GitAuth {
  type: AuthType;
  /** OAuth access token. */
  accessToken?: string;
  /** Personal access token. */
  pat?: string;
  /** Path to decrypted SSH key file (temporary). */
  sshKeyPath?: string;
  /** Raw SSH key data. */
  sshKeyData?: string;
}

interface SshKeyCleanup {
  sshKeyPath: string;
  cleanup: () => Promise<void>;
}

const SSH_KEYS_DIR = ".ssh-keys";

// ── resolveAuth ──────────────────────────────────────────────────────────────

export async function resolveAuth(
  remoteName: string,
  authType: AuthType,
  provider?: string,
): Promise<GitAuth | null> {
  const op = "auth.resolve";
  gitLogger().debug({ op, remote: remoteName });

  try {
    switch (authType) {
      case "oauth": {
        // OAuth is provider-wide (connected once in Settings → Git Providers),
        // so the token is keyed by provider, not remote name.
        if (!provider) return null;
        const tokens = await getProviderOAuthToken(provider);
        if (!tokens?.access_token) return null;

        // Refresh preemptively if the token is expired or about to be — GitLab
        // tokens live only ~2 hours, so this keeps every git op working without
        // the user ever needing to manually reconnect. No-op when the provider
        // doesn't record an expiry (e.g. a non-expiring GitHub OAuth App token).
        if (tokens.expires_at !== undefined && tokens.expires_at - Date.now() < REFRESH_BUFFER_MS) {
          const refreshed = await refreshProviderOAuthToken(provider);
          if (refreshed.ok && refreshed.accessToken) {
            return { type: "oauth", accessToken: refreshed.accessToken };
          }
          gitLogger().warn({
            op: "auth.resolve",
            remote: remoteName,
            error: { code: "OAUTH_REFRESH_FAILED", message: refreshed.error ?? "unknown error" },
          });
          // Fall through with the stale token — the actual git operation will
          // surface a clear auth error if it's truly unusable.
        }
        return { type: "oauth", accessToken: tokens.access_token };
      }
      case "token": {
        const token = await getRemoteToken(remoteName);
        if (!token) return null;
        return { type: "token", pat: token };
      }
      case "ssh": {
        const data = await getRemoteSshKey(remoteName);
        if (!data?.keyData) return null;
        return { type: "ssh", sshKeyData: data.keyData };
      }
      default:
        return null;
    }
  } catch (err) {
    const message = (err as Error).message;
    gitLogger().error({ op, remote: remoteName, error: { code: "AUTH_RESOLVE_FAILED", message } });
    return null;
  }
}

/** How a stored remote config authenticates — the one derivation, so every
 *  caller of `resolveAuth` asks the same question of a config. `authType` is
 *  absent on legacy configs, where the provider implied it. */
export function authTypeFor(config: { authType?: string; provider?: string }): AuthType {
  if (config.authType) return config.authType as AuthType;
  return config.provider === "github" || config.provider === "gitlab" ? "oauth" : "token";
}

/**
 * Resolve credentials for a URL that has NO remote config yet — the clone that
 * happens *before* the remote is recorded (Settings → Repositories → "Clone
 * existing", `git_mount` of a fresh cache, a setup-wizard clone).
 *
 * `resolveAuth` keys credentials by remote NAME, which does not exist yet at
 * that moment; this answers the same question from the URL instead, and does it
 * by calling `resolveAuth` — there is still exactly one reader of stored
 * credentials.
 *
 * Two sources, in order, and no per-host special cases:
 *   1. The provider-wide OAuth token — "connect once in Settings → Integrations
 *      → Git Providers", which is what the UI promises for a github/gitlab URL.
 *   2. A remote the user already configured on the SAME host: a credential for
 *      that host is a credential for this URL. This is what makes a generic
 *      (self-hosted, non-OAuth) host work.
 *
 * `null` means "nothing is configured for this host" — a distinct answer from a
 * credential that the host then rejects, and callers should say so.
 */
export async function resolveAuthForUrl(
  url: string,
  provider?: "github" | "gitlab" | "generic",
): Promise<GitAuth | null> {
  // A local path or file:// URL is not authenticated at all.
  const host = remoteHost(url);
  if (!host) return null;

  if (provider && provider !== "generic") {
    const auth = await resolveAuth(url, "oauth", provider);
    if (auth) return auth;
  }

  for (const config of readRemoteConfigs()) {
    if (remoteHost(config.url) !== host) continue;
    const auth = await resolveAuth(config.name, authTypeFor(config), config.provider);
    if (auth) return auth;
  }

  gitLogger().debug({ op: "auth.resolveForUrl", remote: host, success: false });
  return null;
}

/**
 * Resolve credentials for a repository's remote — the question every git TOOL
 * actually has, since a tool is handed a `repoPath` and a remote NAME.
 *
 * THE BUG THIS EXISTS FOR (053 FR-008). Four tool modules each carried their own
 * `buildAuth`, and all four asked `resolveAuth(remoteName, authType)` with no
 * `provider`. `resolveAuth`'s OAuth arm opens with `if (!provider) return null`,
 * and OAuth is provider-wide — connected once in Settings → Git Providers, keyed
 * by provider rather than by remote name — so the branch holding the credential
 * that `050` records at registration was unreachable BY CONSTRUCTION. In the
 * observed run the agent could not push to a repository BOS had registered
 * itself, and worked around it by pasting a live GitLab PAT into a tool-call
 * argument, where it is now persisted in the conversation file.
 *
 * `origin` is also not a scope: every filesystem BOS knows names its remote
 * `origin`, so a name alone cannot say WHICH repository is meant. The URL can,
 * and `resolveAuthForUrl` already matches on it correctly — by host, which is
 * what a credential is keyed to.
 *
 * `null` means "nothing is configured for this host", which is a different
 * answer from "a credential exists and the host rejected it". Callers should
 * say so.
 */
export async function resolveAuthForRepo(repoPath: string, remoteName: string): Promise<GitAuth | null> {
  let url: string;
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", remoteName], { cwd: repoPath });
    url = stdout.trim();
  } catch (err) {
    // A remote that is not configured is an ordinary state — a local-only
    // repository, or a tool asked about the wrong name — and means "no
    // credential", not "the lookup broke". Logged rather than thrown because
    // the caller's next step (attempt the operation unauthenticated, and let
    // git report what really happened) is the same either way.
    gitLogger().debug({ op: "auth.resolveForRepo", remote: remoteName, error: { code: "NO_SUCH_REMOTE", message: (err as Error).message } });
    return null;
  }
  if (!url) return null;
  return resolveAuthForUrl(url, providerForUrl(url));
}

/** Which provider a URL belongs to, so `resolveAuthForUrl` can try the
 *  provider-wide OAuth token first. Mirrors `detectProvider` in
 *  lib/specs/repositories.ts — the registration path's own rule — rather than
 *  inventing a second one. */
function providerForUrl(url: string): "github" | "gitlab" | "generic" {
  const u = url.toLowerCase();
  if (u.includes("github.com")) return "github";
  if (u.includes("gitlab.com") || u.includes("gitlab.")) return "gitlab";
  return "generic";
}

/**
 * The credential a git TOOL should use: an inline override when the caller
 * supplied one, otherwise whatever BOS has recorded for that repository's
 * remote.
 *
 * ONE implementation of a policy that was hand-copied into four tool modules
 * (`git_push`, `git_fetch`, `git_merge`, `git_mount`), each of which also
 * duplicated the SAME defect — see `resolveAuthForRepo`. Copying a policy is
 * never acceptable at any count; copying a broken one four times is how a user
 * ends up pasting a PAT into a chat message to get around it.
 *
 * The inline override is retained for the genuine case — a credential BOS does
 * not hold — but it is no longer the only path that works.
 */
export async function buildRepoAuth(
  repoPath: string,
  remoteName: string,
  authType?: string,
  token?: string,
): Promise<GitAuth | null> {
  if (authType && token) {
    const at = authType as AuthType;
    if (at === "ssh") return { type: at, sshKeyData: token };
    if (at === "oauth") return { type: at, accessToken: token };
    return { type: at, pat: token };
  }
  return resolveAuthForRepo(repoPath, remoteName);
}

// ── configureSshAuth ─────────────────────────────────────────────────────────

export async function configureSshAuth(
  sshKeyData: string,
  passphrase?: string,
): Promise<SshKeyCleanup> {
  const op = "auth.configureSsh";
  gitLogger().debug({ op });

  const keysDir = path.join(dataDir(), SSH_KEYS_DIR);
  await fs.mkdir(keysDir, { recursive: true });

  const keyFileName = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.key`;
  const keyPath = path.join(keysDir, keyFileName);

  // Write key with restricted permissions.
  await writeFile(keyPath, sshKeyData, { mode: 0o600 });

  // If passphrase is provided, write it to a companion file for ssh-add.
  // (In practice, passphrases should only be provided via secure UI channel.)
  if (passphrase) {
    const passPath = keyPath + ".pass";
    await writeFile(passPath, passphrase, { mode: 0o600 });
  }

  gitLogger().debug({ op, repoPath: keyPath });

  const cleanup = async (): Promise<void> => {
    // A decrypted SSH private key (or its passphrase) left on disk is a real
    // security exposure, not a cosmetic one — a failed cleanup must be loud,
    // not silently swallowed, so an operator can find and remove it.
    try {
      await fs.rm(keyPath, { force: true });
    } catch (err) {
      gitLogger().error({ op, repoPath: keyPath, error: { code: "SSH_KEY_CLEANUP_FAILED", message: `failed to remove temporary SSH key at ${keyPath}: ${(err as Error).message}` } });
    }
    if (passphrase) {
      try {
        await fs.rm(keyPath + ".pass", { force: true });
      } catch (err) {
        gitLogger().error({ op, repoPath: `${keyPath}.pass`, error: { code: "SSH_KEY_CLEANUP_FAILED", message: `failed to remove temporary SSH passphrase file at ${keyPath}.pass: ${(err as Error).message}` } });
      }
    }
  };

  return { sshKeyPath: keyPath, cleanup };
}

// ── validateAuth ─────────────────────────────────────────────────────────────

export async function validateAuth(
  url: string,
  auth: GitAuth,
): Promise<{ ok: boolean; error?: string }> {
  const op = "auth.validate";
  gitLogger().debug({ op, remote: url });

  try {
    const result = await testConnection(url, auth);
    if (result.ok) {
      gitLogger().info({ op, remote: url, success: true });
      return { ok: true };
    }
    gitLogger().warn({ op, remote: url, success: false, error: { code: "AUTH_VALIDATION_FAILED", message: result.error ?? "Connection failed" } });
    return { ok: false, error: result.error };
  } catch (err) {
    const message = (err as GitError).message ?? (err as Error).message;
    gitLogger().error({ op, remote: url, error: { code: "AUTH_VALIDATION_FAILED", message } });
    return { ok: false, error: message };
  }
}

// ── refreshProviderOAuthToken ───────────────────────────────────────────────

// Refresh if the token expires within this window — short on purpose (git
// remotes' tokens are typically short-lived, e.g. GitLab's ~2h), so this only
// fires close to actual expiry rather than on every single git operation.
const REFRESH_BUFFER_MS = 2 * 60_000;

export interface OAuthRefreshResult {
  ok: boolean;
  accessToken?: string;
  /** Human-readable reason when ok is false. */
  error?: string;
  /** True when the refresh token itself is dead (e.g. revoked) — the user
   *  must fully reconnect in Settings → Integrations → Git Providers. */
  reconnectRequired?: boolean;
}

/**
 * Refresh a git-remotes OAuth access token using its stored refresh_token.
 * Provider-wide, same scoping as the token itself (see StoredOAuthToken).
 * Returns `reconnectRequired: true` when there's no refresh_token on file —
 * this is the normal case for a GitHub OAuth App without token expiration
 * enabled, where the original access_token simply never expires and this
 * function is never reached (resolveAuth only calls it when expires_at is set
 * and imminent).
 */
export async function refreshProviderOAuthToken(providerId: string): Promise<OAuthRefreshResult> {
  const op = "auth.refreshOAuthToken";
  try {
    const stored = await getProviderOAuthToken(providerId);
    if (!stored?.refresh_token) {
      return {
        ok: false,
        error: "No refresh token on file — reconnect required.",
        reconnectRequired: true,
      };
    }

    const creds = await getSecretsStore().getGitProviderCredentials(providerId);
    if (!creds?.clientId || !creds?.clientSecret) {
      return { ok: false, error: `No OAuth client credentials configured for '${providerId}'.` };
    }

    const providerManifest = getOAuthProvider(providerId);
    const tokenUrl = providerId === "gitlab" ? getGitLabAuthUrls(creds.instanceUrl).tokenUrl : providerManifest?.tokenUrl;
    if (!tokenUrl) {
      return { ok: false, error: `No token URL for provider '${providerId}'.` };
    }

    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refresh_token,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      }).toString(),
    });
    // An error body that is not JSON is the one expected "no"; it reads as {}.
    const body = ((parseJsonOrUndefined(await res.text()) ?? {}) as Record<string, unknown>);

    if (!res.ok) {
      const desc = (body.error_description as string) ?? (body.error as string) ?? `HTTP ${res.status}`;
      const reconnectRequired = body.error === "invalid_grant";
      gitLogger().error({ op, provider: providerId, error: { code: "OAUTH_REFRESH_FAILED", message: desc } });
      return { ok: false, error: desc, reconnectRequired };
    }

    const accessToken = body.access_token as string | undefined;
    if (!accessToken) {
      return { ok: false, error: "Provider did not return access_token on refresh." };
    }
    const expiresIn = body.expires_in as number | undefined;
    // GitLab rotates the refresh token on every use — always persist whatever
    // the response sends, falling back to the old one if it sent none.
    const newRefreshToken = (body.refresh_token as string | undefined) ?? stored.refresh_token;

    const newToken: StoredOAuthToken = {
      access_token: accessToken,
      refresh_token: newRefreshToken,
      ...(typeof expiresIn === "number" ? { expires_at: Date.now() + expiresIn * 1000 } : {}),
    };
    await setProviderOAuthToken(providerId, newToken);

    // Keep remote-config metadata (used for UI display) in sync.
    const configs = readRemoteConfigs();
    for (const remoteConfig of configs.filter((c) => c.provider === providerId)) {
      updateRemoteConfig(remoteConfig.name, { oauthTokenExpiresAt: newToken.expires_at });
    }

    gitLogger().info({ op, provider: providerId, success: true });
    return { ok: true, accessToken };
  } catch (err) {
    const message = (err as Error).message;
    gitLogger().error({ op, provider: providerId, error: { code: "OAUTH_REFRESH_FAILED", message } });
    return { ok: false, error: message };
  }
}
