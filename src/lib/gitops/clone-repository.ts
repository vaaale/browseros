import "server-only";
import { execFile as exec } from "@/lib/process";
import { logger } from "@/lib/logging";
import { remoteHost } from "./remote-url";
import type { GitError } from "./git-ops";

// Bringing a repository the user named into BrowserOS: clone it with the
// credential BOS already has for its host, and record its remote so pull/push
// authenticate the same way. ONE implementation for every caller — Settings →
// Repositories' projects (specs/repositories.ts) and the user's marketplaces
// (marketplace/writable-admin.ts, 071) — because each step is a policy (which
// credential, which default branch, which error a missing credential reads
// as), and a second copy is how the two would come to disagree.

const COMPONENT = "gitops.clone-repository";

/** Turn a failed clone into something the user can act on.
 *
 *  git's own words for "I have no credential and no terminal to ask on" are
 *  `fatal: could not read Username for '<host>': No such device or address`,
 *  which reads as a broken URL rather than as missing configuration. Both auth
 *  outcomes get a named cause and a place to fix it, and they are told apart —
 *  "nothing is configured" and "what is configured was refused" have different
 *  fixes. git's own message is kept, after the explanation, so a diagnosis is
 *  still possible from the error alone.
 *
 *  Anything that is NOT an auth failure is passed through untouched. */
function cloneFailure(err: unknown, url: string, hadCredential: boolean): Error {
  const gitErr = err as Partial<GitError> | undefined;
  const detail = (gitErr?.message ?? String(err)).trim();
  if (gitErr?.code !== "GIT_AUTH_FAILURE") {
    return err instanceof Error ? err : new Error(detail);
  }
  const host = remoteHost(url) ?? url;
  const cause = hadCredential
    ? `${host} rejected the credential BrowserOS has for it. Reconnect it in Settings -> Integrations -> Git Providers, or update that host's token, and try again.`
    : `no credential is configured for ${host}. Connect it in Settings -> Integrations -> Git Providers — or add a remote for that host with a personal access token — and try again.`;
  return new Error(`Could not clone ${url}: ${cause}\n\ngit said: ${detail}`);
}

/** Clone `url` into `dest` with the credential configured for its host —
 *  the one Settings -> Integrations -> Git Providers holds for GitHub/GitLab,
 *  or a stored remote's token for any other host. A failure for want of one
 *  says so and names where to fix it. */
export async function cloneWithCredentials(url: string, provider: "github" | "gitlab" | "generic", dest: string, branch?: string): Promise<void> {
  const { cloneRepo } = await import("./git-ops");
  const { resolveAuthForUrl } = await import("./auth");
  const { assertAllowedRemote } = await import("./remote-policy");
  // THE allow-list (remote-url.ts), before anything is resolved or cloned; git
  // then runs with only the transports this URL's policy admits.
  const allowProtocols = await assertAllowedRemote({ url });
  const auth = await resolveAuthForUrl(url, provider);
  try {
    await cloneRepo(url, dest, branch, auth ?? undefined, { allowProtocols });
  } catch (err) {
    throw cloneFailure(err, url, auth !== null);
  }
}

/** The branch a fresh clone landed on — i.e. the remote's default branch.
 *
 *  Read from `refs/remotes/origin/HEAD` first, which is what the remote SAYS its
 *  default is, and only then from the local checkout. The two agree immediately
 *  after a clone and stop agreeing the moment BOS moves to a feature branch, so
 *  preferring the remote's answer keeps this correct if it is ever called later.
 *
 *  Undefined on failure rather than a guess: pull/push already fall back to the
 *  current branch, and recording a wrong default would send a push somewhere the
 *  user never chose. */
export async function clonedDefaultBranch(repoRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: repoRoot });
    const ref = stdout.trim();
    if (ref.startsWith("origin/")) return ref.slice("origin/".length);
  } catch (err) {
    // No origin/HEAD — git's own "no": normal for a clone of an empty repo,
    // and for some servers. The checkout below still answers. Anything else
    // is a failure.
    if (!/is not a symbolic ref/.test(String((err as { stderr?: unknown }).stderr ?? ""))) throw err;
  }
  try {
    const { stdout } = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot });
    const branch = stdout.trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch (err) {
    logger().warn(COMPONENT, "could not determine the cloned default branch", { repoRoot, error: (err as Error).message });
    return undefined;
  }
}

/** Record a fresh clone's `origin` under its GitFS id, so pull/push
 *  authenticate the same way every other remote does — credentials are
 *  provider-wide and configured once in Settings -> Integrations -> Git
 *  Providers. Without this the repository clones fine and then cannot fetch,
 *  which reads as a broken repo rather than as missing credentials. */
export async function recordOriginRemote(input: { filesystem: string; url: string; provider: "github" | "gitlab" | "generic"; repoRoot: string }): Promise<void> {
  const { addRemoteConfig, removeRemoteConfigsForFilesystem } = await import("./remote-config");
  // Nothing under this id can legitimately pre-date a clone that just created
  // the checkout, so anything here is residue from an earlier one. Left in
  // place it does not merely clutter: `getUniqueRemoteName` counts it, so this
  // remote would be named `origin-2`, and "the remote called origin" would
  // then resolve to the dead entry.
  const stale = removeRemoteConfigsForFilesystem(input.filesystem);
  if (stale > 0) {
    logger().info(COMPONENT, "cleared remote configs left by an earlier registration", { id: input.filesystem, count: stale });
  }
  addRemoteConfig({
    name: "origin",
    url: input.url,
    provider: input.provider,
    authType: input.provider === "generic" ? "token" : "oauth",
    autoPush: false,
    filesystem: input.filesystem,
    // The branch `git clone` actually checked out — the remote's own default.
    // Recorded now because this is the one moment it is known for free; every
    // later reader would have to ask the remote again, and pull/push fall back
    // to whatever happens to be checked out locally, which stops being the
    // remote's default the first time BOS moves to a feature branch.
    defaultBranch: await clonedDefaultBranch(input.repoRoot),
  });
}

/** The URLs a repository's remotes point at (`git remote -v`). */
export async function remoteUrlsOf(repoRoot: string): Promise<string[]> {
  const { stdout } = await exec("git", ["remote", "-v"], { cwd: repoRoot });
  return [...new Set(stdout.split("\n").map((line) => line.split(/\s+/)[1]).filter((u): u is string => !!u))];
}
