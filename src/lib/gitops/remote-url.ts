// Pure (framework-free, non-"server-only") parsing of git remote URLs.
//
// Kept separate from auth.ts and remote-config.ts so it is importable from
// anywhere — including the client — and unit-testable without the server
// import chain, the same split as git-credential-helper-script.ts.

/**
 * The host a git URL points at, or `null` when the URL is not a network
 * remote (a local path, or `file://`).
 *
 * Handles every spelling git accepts for a remote:
 *   https://host/owner/repo.git     → host
 *   https://user@host:8443/x.git    → host
 *   ssh://git@host:2222/owner/repo  → host
 *   git@host:owner/repo.git         → host        (scp-like syntax)
 *   /srv/repos/app.git              → null        (a local path)
 *
 * Lower-cased, port stripped, so two spellings of one host compare equal.
 */
export function remoteHost(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;

  // scp-like `user@host:path` — no scheme, and the colon is NOT a port.
  // Checked before the scheme match so `git@host:owner/repo` is not read as
  // the scheme `git@host`.
  const scp = /^[^/@]+@([^/:]+):/.exec(raw);
  if (scp) return scp[1].toLowerCase();

  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)/.exec(raw);
  if (!scheme) return null; // a plain path
  if (scheme[1].toLowerCase() === "file") return null;

  const authority = scheme[2];
  const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  const host = hostPort.replace(/:\d+$/, "").toLowerCase();
  return host || null;
}

/** Whether a URL addresses a network remote (so credentials can apply to it). */
export function isRemoteUrl(url: string): boolean {
  return remoteHost(url) !== null;
}
