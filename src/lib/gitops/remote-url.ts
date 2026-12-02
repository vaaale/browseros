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

/** Do two git URLs name one repository? `git@host:owner/repo.git` and
 *  `https://host/owner/repo` are the same repository spelled two ways, and
 *  adding both would put two BrowserOS repositories over one remote (050).
 *  THE comparison — every "already added" check uses it. */
export function sameRemoteUrl(a: string, b: string): boolean {
  const norm = (u: string) =>
    u.trim().toLowerCase()
      .replace(/\/+$/, "")
      .replace(/\.git$/, "")
      .replace(/^git@([^:]+):/, "$1/")
      .replace(/^[a-z+]+:\/\//, "")
      .replace(/\/+$/, "");
  return norm(a) === norm(b);
}

// ── The allow-list (integrations/001 FR-011) ─────────────────────────────────
//
// THE rule for a URL entering BOS as a git remote — added, edited, cloned or
// listed. https, ssh (`ssh://` or scp-like `user@host:path`) and, with the
// user's opt-in, http. Everything else is refused before git sees it: `ext::`
// runs a command, `fd::` and other `<transport>::` remote helpers run code,
// `file://` and plain paths read this machine's repositories, `git://` is
// unauthenticated and unencrypted. A local path is admitted only by the test
// allowance (`allowLocal`), which only the unit suite sets. The server reads
// the policy through src/lib/gitops/remote-policy.ts.

export type RemoteUrlKind = "https" | "http" | "ssh" | "local" | "other";

export interface RemoteUrlPolicy {
  /** The user turned on "Allow http:// remotes" (Settings → Repositories). */
  allowHttp: boolean;
  /** Tests only: a local path or file:// URL as a remote. */
  allowLocal: boolean;
}

/** What kind of remote a URL is, by the spelling git would act on. */
export function remoteUrlKind(url: string): RemoteUrlKind {
  const u = url.trim();
  if (/^https:\/\//i.test(u)) return "https";
  if (/^http:\/\//i.test(u)) return "http";
  if (/^(?:ssh|git\+ssh|ssh\+git):\/\//i.test(u)) return "ssh";
  if (/^file:\/\//i.test(u)) return "local";
  // `<transport>::<address>` — a remote helper (ext::, fd::, …) — or any other scheme.
  if (/^[A-Za-z][A-Za-z0-9+.-]*(?:::|:\/\/)/.test(u)) return "other";
  // scp-like `user@host:path`: git reads it as ssh.
  if (/^[^\s/@:]+@[^\s/:]+:/.test(u)) return "ssh";
  // `host:path` with no user is scp-like too, but FR-011 names `git@` only.
  if (/^[^/:]+:/.test(u)) return "other";
  return "local";
}

/** The host of an https/http/ssh URL as git would read it (port and user stripped). */
function hostOf(url: string): string {
  const scp = /^[^\s/@:]+@([^\s/:]+):/.exec(url);
  if (scp && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return scp[1];
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  return hostPort.startsWith("[") ? hostPort.slice(0, hostPort.indexOf("]") + 1) : hostPort.replace(/:\d*$/, "");
}

/** The userinfo (before '@') of a scheme or scp-like URL, if any. */
function userinfoOf(url: string): string | undefined {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)@/.exec(url);
  if (scheme) return scheme[1];
  return /^([^\s/@:]+)@[^\s/:]+:/.exec(url)?.[1];
}

/** Why `url` may not be a remote under `policy`, or null when it may. */
export function remoteUrlRefusal(url: string, policy: RemoteUrlPolicy): string | null {
  const u = url.trim();
  if (!u) return "A remote URL is required.";
  if (u.startsWith("-")) return "A remote URL cannot begin with '-' (git would read it as an option).";
  const kind = remoteUrlKind(u);
  if (kind !== "other" && /[\s\u0000-\u001f\u007f]/.test(u)) return "A remote URL cannot contain spaces or control characters.";
  switch (kind) {
    case "https":
    case "ssh":
    case "http": {
      const host = hostOf(u);
      if (!host) return "The remote URL names no host.";
      if (host.startsWith("-")) return "A remote's host cannot begin with '-' (ssh would read it as an option).";
      // A credential never rides in a URL: a URL is saved in .git/config,
      // BOS's remote list, the Repositories dialog and every log line naming
      // the remote. The token belongs in the token store, which the credential
      // helper hands git per call. SSH's bare user (`git@host:…`,
      // `ssh://git@host/…`) names an account, not a secret, and is kept.
      const userinfo = userinfoOf(u);
      if (userinfo !== undefined && (kind !== "ssh" || userinfo.includes(":"))) {
        return "The remote URL carries a credential (the part before '@'). A URL is saved in git's config, in BrowserOS's remote list and in its logs, so a credential never goes in it: give the URL without it and pass the token as the remote's credential, which goes in the encrypted token store.";
      }
      if (kind === "http" && !policy.allowHttp) {
        return "http:// sends your code and credentials unencrypted. Use https:// or ssh — or, for a self-hosted server that only speaks http, turn on \"Allow http:// remotes\" in Settings → Repositories.";
      }
      return null;
    }
    case "local":
      return policy.allowLocal
        ? null
        : "A local path or file:// URL is not an allowed remote: it reads this machine's own files. Use an https://, ssh:// or git@host:path URL.";
    case "other": {
      const scheme = /^([A-Za-z][A-Za-z0-9+.-]*)(::|:\/\/)?/.exec(u);
      const named = scheme?.[2] ? `${scheme[1]}${scheme[2]}` : "this form";
      const why = /^ext::/i.test(u) ? " (it runs a command on this machine)" : "";
      return `${named} is not an allowed remote${why}. Use an https://, ssh:// or git@host:path URL.`;
    }
  }
}

/** Why `name` may not name a git remote, or null when it may. A name reaches
 *  git as an argument — BOS passes it after `--`, but the Supervisor, scripts
 *  and the user's own shell do not, and git itself accepts `-v` as a name. */
export function remoteNameRefusal(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return `"${name}" is not a valid remote name: use letters, digits, ".", "_" and "-", starting with a letter or digit.`;
  }
  if (name.endsWith(".lock") || name.includes("..")) return `"${name}" is not a valid remote name.`;
  return null;
}
