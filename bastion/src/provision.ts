import fs from "fs";
import path from "path";
import { BOS_DEFAULT_REMOTE, readSourceRemotes, resolveUpdateSource, type GitRemoteEntry } from "./update-source";
import { integrateByPull, isShallowRepo, isValidGitRepo, trustedGit, type GitRunner } from "./source-git";
import type { Config } from "./config";
import {
  containerName,
  createBosContainer,
  createNmVolume,
  inspectContainer,
  removeNmVolume,
  removeUserContainer,
  removeUserNetwork,
  startContainer,
  startUserContainer,
  stopContainer,
} from "./docker";
import * as logStore from "./log-store";
import { resolveRemoteToken, buildGitCredential, refreshOAuthToken } from "./secrets-reader";
import { containerOwner } from "./user-files";
import { withUserSandbox, type UserSandbox } from "./user-sandbox";


const USERNAME_RE = /^[a-z0-9_-]+$/;

/** The git remote name reserved for the bastion's own source — cannot be
 *  edited or deleted by the user and serves as the "factory reset" anchor. */
// The update's source rule lives in ./update-source (one rule for the update
// and the account page); re-exported for the modules that import it from here.
export { BOS_DEFAULT_REMOTE };

export function assertValidUsername(username: string): void {
  if (!USERNAME_RE.test(username)) {
    throw new Error(`Invalid username '${username}': must match [a-z0-9_-]`);
  }
}

function srcDir(username: string, cfg: Config): string {
  return path.join(cfg.volumeBase, username, "src");
}

function dataDir(username: string, cfg: Config): string {
  return path.join(cfg.volumeBase, username, "data");
}

function worktreesDir(username: string, cfg: Config): string {
  return path.join(cfg.volumeBase, username, "worktrees");
}

function dataClonesDir(username: string, cfg: Config): string {
  return path.join(cfg.volumeBase, username, "data-clones");
}

// ── Full provision ─────────────────────────────────────────────────────────────

/** Provision a brand-new user: create dirs, clone src, create nm volume, create+start container.
 *  Idempotent and self-healing — safe to re-run after a partial/interrupted attempt. */
export async function provisionUser(
  username: string,
  cfg: Config,
  onProgress?: (msg: string) => void,
): Promise<string> {
  assertValidUsername(username);

  const data = dataDir(username, cfg);
  fs.mkdirSync(data, { recursive: true });

  const src = srcDir(username, cfg);
  // Ensure a valid source checkout. Self-heal from a partial/interrupted prior
  // provision: if src exists but isn't a healthy git repo (e.g. a half-finished
  // clone left a non-empty directory), wipe it so `git clone` gets a clean
  // destination instead of failing with "destination path already exists".
  // Asked in the user's sandbox: it is the user's .git/config git would obey.
  const valid = fs.existsSync(path.join(src, ".git")) &&
    (await withUserSandbox(username, cfg, (sb) => isValidGitRepo(sb.git), onProgress));
  if (!valid) {
    freshSrcDir(src, cfg);
    await withUserSandbox(username, cfg, (sb) =>
      cloneSrc(sb, cfg, data, (msg) => logStore.append(username, `[provision] ${msg}`)), onProgress);
  }

  await createNmVolume(username);
  const containerId = await createBosContainer(username, cfg, onProgress);
  await startContainer(containerId);
  return containerId;
}

// ── Deprovisioning ─────────────────────────────────────────────────────────────

interface DeprovisionOpts {
  wipeSrc: boolean;
  wipeData: boolean;
  wipeNm: boolean;
}

export async function deprovisionUser(username: string, cfg: Config, opts: DeprovisionOpts): Promise<void> {
  assertValidUsername(username);
  await removeUserContainer(username);
  // Its own network goes with it; the next provision creates a fresh one.
  await removeUserNetwork(username);

  const src = srcDir(username, cfg);
  const data = dataDir(username, cfg);

  if (opts.wipeSrc && fs.existsSync(src)) {
    fs.rmSync(src, { recursive: true, force: true });
  }
  // Worktrees are git worktrees of src — wipe them together with src.
  if (opts.wipeSrc && fs.existsSync(worktreesDir(username, cfg))) {
    fs.rmSync(worktreesDir(username, cfg), { recursive: true, force: true });
  }
  if (opts.wipeData && fs.existsSync(data)) {
    fs.rmSync(data, { recursive: true, force: true });
  }
  // Data-clones are snapshots of data — wipe them together with data.
  if (opts.wipeData && fs.existsSync(dataClonesDir(username, cfg))) {
    fs.rmSync(dataClonesDir(username, cfg), { recursive: true, force: true });
  }
  if (opts.wipeNm) {
    await removeNmVolume(username);
  }
}

// ── Re-provision operations (FR-014) ──────────────────────────────────────────

/** Just stop and restart the container. */
export async function reprovisionRestart(username: string, cfg: Config): Promise<void> {
  const info = await inspectContainer(containerName(username));
  if (!info) throw new Error(`No container for user ${username}`);
  if (info.State.Running) await stopContainer(info.Id);
  await startUserContainer(username, cfg);
}

/** Wipe data/, restart. */
export async function reprovisionResetData(username: string, cfg: Config): Promise<void> {
  await deprovisionUser(username, cfg, { wipeSrc: false, wipeData: true, wipeNm: false });
  fs.mkdirSync(dataDir(username, cfg), { recursive: true });
  await _reproStart(username, cfg);
}

/**
 * An empty `src/` for a clone. Made by root in the user's root-owned directory
 * and handed to the container's account before anything runs in it, so the
 * clone — in the user's sandbox, as that account — needs no chown afterwards.
 */
function freshSrcDir(src: string, cfg: Config): void {
  fs.rmSync(src, { recursive: true, force: true });
  fs.mkdirSync(src, { recursive: true });
  const { uid, gid } = containerOwner(cfg);
  fs.lchownSync(src, uid, gid);
}

/** Clone the deployment's source into the (empty) checkout, in the sandbox —
 *  from the Bastion's mirror, mounted at `cfg.bosRepoPath`. */
async function cloneSrc(sb: UserSandbox, cfg: Config, data: string, log: (msg: string) => void): Promise<void> {
  await sb.git(["clone", "--quiet", "--branch", cfg.bosBaseRef, "--", cfg.bosRepoPath, "."], { timeoutMs: 600_000 });
  // Rename the default "origin" remote to the reserved name so users can
  // register their own remotes without losing the bastion's anchor point.
  // A fresh clone always has `origin`, so a failure here is real — and,
  // swallowed, it left the deployment checkout named `origin`, the user's
  // own `origin` could not be restored, and every pull went to the wrong
  // place with nothing failing.
  await sb.git(["remote", "rename", "origin", BOS_DEFAULT_REMOTE]);
  // Re-add any remotes already on record (data/ survives a re-clone).
  await restoreCustomRemotes(sb.git, data, log);
}

function readGitRemoteEntry(data: string, remoteName: string): GitRemoteEntry | null {
  return readSourceRemotes(data).find((r) => r.name === remoteName) ?? null;
}

async function listActualGitRemotes(git: GitRunner): Promise<string[]> {
  // Not `[]` on failure: read as "no remotes", every remote would be re-added
  // over the top of the real ones.
  const { stdout } = await git(["remote"]);
  return stdout.trim().split("\n").map((r) => r.trim()).filter(Boolean);
}

/**
 * Re-add user-registered bos-src remotes into a freshly-cloned checkout.
 *
 * git-remotes.json lives in data/ and survives src/ being wiped and re-cloned
 * (Reset to default, full re-provision), but the actual git remotes live in
 * src/.git/config and do NOT survive a re-clone. Without this, a user's
 * custom remote becomes "orphaned" — still selectable in the source
 * configuration UI, but absent from git, causing fetch to fail with
 * "does not appear to be a git repository".
 */
async function restoreCustomRemotes(git: GitRunner, data: string, log: (msg: string) => void): Promise<void> {
  const configured = readSourceRemotes(data).filter((r) => r.name !== BOS_DEFAULT_REMOTE);
  if (!configured.length) return;
  const existing = new Set(await listActualGitRemotes(git));
  for (const remote of configured) {
    if (existing.has(remote.name)) continue;
    try {
      await git(["remote", "add", "--", remote.name, remote.url]);
      log(`Restored remote '${remote.name}' → ${remote.url}`);
    } catch (e) {
      log(`Could not restore remote '${remote.name}' (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * How remote changes are integrated into the user's `src/` checkout.
 *
 * - `reset` — **discards local commits**: hard-reset the target branch onto the
 *   fetched tip. This is the long-standing "Update source" behaviour, and it is
 *   the right one when the checkout should exactly match the remote.
 * - `pull` — **preserves local commits**: fast-forward if possible, otherwise
 *   merge. Refuses rather than clobbering when the tree is dirty or the merge
 *   conflicts. Use this when the user has their own work in `src/` — a promoted
 *   self-modification lands as a commit on the base branch in this very
 *   checkout, and a reset would silently throw it away.
 */
export type UpdateSourceMode = "reset" | "pull";

/**
 * Give the deployment's source checkout real history, once, at bastion startup.
 *
 * Dokploy clones `code/` with `--depth 1 --single-branch` **and deletes and
 * re-clones it on every redeployment**. That breaks the per-user clones which
 * fetch from it (`bos-default` → `/bos-src`): a shallow remote cannot supply the
 * connecting history, so `git fetch` dies with "did not send all necessary
 * objects", and there is no merge base for a pull.
 *
 * Because `code/` is ephemeral by design, a manual `--unshallow` would be undone
 * by the next deploy — so the repair has to run automatically. The bastion starts
 * on every deploy, which makes this the right place for it. Idempotent: once the
 * repo has history the shallow check short-circuits.
 *
 * Never throws. A bastion that cannot reach the git remote must still start.
 */
export async function ensureSourceRepoHasHistory(cfg: Config): Promise<void> {
  const log = (msg: string) => console.log(`[bastion] [source-repo] ${msg}`);
  // The one containment: whatever fails here is logged with its cause and the
  // bastion starts anyway (see the doc comment). Nothing inside answers a
  // failure with a plausible "no".
  try {
    await deepenSourceRepo(cfg.bosRepoPath, log);
  } catch (err) {
    log(`could not check or deepen ${cfg.bosRepoPath}: ${err instanceof Error ? err.message : String(err)}\n` +
        `  "Pull / Update Source" may refuse until it has history.`);
  }
}

async function deepenSourceRepo(repo: string, log: (msg: string) => void): Promise<void> {
  // `.git` can be a file (worktrees), so ask git rather than stat-ing a path.
  // Only git's own "not a git repository" means it isn't one.
  const git = trustedGit(repo);
  const isRepo = await git(["rev-parse", "--git-dir"]).then(
    () => true,
    (err: unknown) => {
      if (/not a git repository/i.test(String((err as { stderr?: unknown }).stderr ?? (err as Error).message))) return false;
      throw err;
    },
  );
  if (!isRepo) {
    log(`${repo} is not a git repository — skipping (nothing to deepen)`);
    return;
  }
  if (!(await isShallowRepo(git))) return;

  const remote = await pickRemote(git);
  if (!remote) {
    log(`${repo} is shallow but has no remote — cannot fetch history. ` +
        `Per-user "Pull / Update Source" will be unavailable.`);
    return;
  }

  log(`${repo} is a shallow clone — fetching full history from "${remote}" so per-user clones can fetch and merge …`);
  try {
    // 10 minutes: a cold unshallow of a large repo over a slow link is still
    // preferable to leaving every source update broken.
    await git(["fetch", "--unshallow", remote], { timeoutMs: 600_000 });
    log("full history restored");
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    // Already complete (e.g. a previous run, or a non-shallow re-clone) is fine.
    if (/on a complete repository does not make sense/i.test(raw)) {
      log("already has full history");
      return;
    }
    log(`could not deepen ${repo}: ${raw.split("\n")[0]}\n` +
        `  Source updates will fall back to --depth=1, and "Pull / Update Source" will refuse.`);
  }
}

/** The remote to fetch history from — "origin" if present, else the first one. */
async function pickRemote(git: GitRunner): Promise<string | null> {
  // A failure propagates to ensureSourceRepoHasHistory's containment — read
  // as null it was logged as "has no remote", which was not the problem.
  const { stdout } = await git(["remote"]);
  const remotes = stdout.split("\n").map((r) => r.trim()).filter(Boolean);
  if (remotes.length === 0) return null;
  return remotes.includes("origin") ? "origin" : remotes[0];
}

/** Deepen a shallow clone in place. Returns whether it now has history. */
async function tryUnshallow(
  git: GitRunner,
  remote: string,
  branch: string,
  credArgs: string[],
  credEnv: Record<string, string>,
  log: (msg: string) => void,
): Promise<boolean> {
  try {
    await git([...credArgs, "fetch", "--unshallow", remote, branch], { timeoutMs: 600_000, env: credEnv });
    return !(await isShallowRepo(git));
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    log(`Could not deepen this checkout: ${raw.split("\n")[0]}`);
    return !(await isShallowRepo(git));
  }
}

export interface SourceUpdateResult {
  remote: string;
  branch: string;
  fetchedCommit: string;
  commit: string;
  changed: boolean;
}

/** git fetch + integrate the target branch, then start the container.
 *  Respects the user's update-source preference (remote + branch). */
export async function reprovisionUpdateSrc(
  username: string,
  cfg: Config,
  mode: UpdateSourceMode = "reset",
): Promise<SourceUpdateResult> {
  const data = dataDir(username, cfg);
  const tag = mode === "pull" ? "pull-and-update-src" : "update-src";
  const log = (msg: string) => logStore.append(username, `[${tag}] ${msg}`);

  // The one rule the account page shows (./update-source).
  const { remote: targetRemote, branch: configuredBranch, explicit } = resolveUpdateSource(data, cfg.bosBaseRef);

  // Every git command below runs in the user's sandbox, as the container's
  // account: it is the user's checkout, and git obeys its config
  // (./user-sandbox). The Bastion itself only reads the user's settings and
  // credentials (./update-source, ./secrets-reader — never through a link).
  const { info, result } = await withUserSandbox(username, cfg, async ({ git, run }) => {
    const currentBranch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    const previousCommit = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (configuredBranch === null && currentBranch === "HEAD") {
      throw new Error("Source checkout has no current branch. Set a branch in Source configuration before updating.");
    }
    const targetBranch = configuredBranch ?? currentBranch;
    log(`Starting source update (mode: ${mode}, remote: ${targetRemote}, branch: ${targetBranch}${explicit ? ", saved remote" : ""})`);
    // Migrate legacy "origin" remotes to "bos-default" in existing checkouts.
    try {
      const currentRemotes = await listActualGitRemotes(git);
      if (!currentRemotes.includes(BOS_DEFAULT_REMOTE) && currentRemotes.includes("origin")) {
        log(`Migrating "origin" remote → "${BOS_DEFAULT_REMOTE}" …`);
        await git(["remote", "rename", "origin", BOS_DEFAULT_REMOTE]);
        log("Migration done");
      }
    } catch (e) {
      log(`Remote migration warning (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    }

    // Self-heal: git-remotes.json (in data/) can drift out of sync with the
    // actual git remotes (in src/.git/config) — e.g. after "Reset to default"
    // or a fresh redeploy wiped src/ while the JSON metadata survived. Re-add
    // the target remote to git if it's configured but missing, instead of
    // letting `git fetch` fail with "does not appear to be a git repository".
    if (targetRemote !== BOS_DEFAULT_REMOTE) {
      const currentRemotes = await listActualGitRemotes(git);
      if (!currentRemotes.includes(targetRemote)) {
        const entry = readGitRemoteEntry(data, targetRemote);
        if (!entry) {
          throw new Error(
            `Remote '${targetRemote}' is selected as the update source but is not registered in git ` +
            `and has no matching entry in your BOS Git Remotes settings. Re-add it there, or switch ` +
            `the source remote in your account settings.`,
          );
        }
        log(`Remote '${targetRemote}' missing from git — re-adding from stored config (${entry.url}) …`);
        await git(["remote", "add", "--", targetRemote, entry.url]);
        log("Remote re-added");
      }
    }

    // Resolve credentials for non-default remotes.
    let credArgs: string[] = [];
    let credEnv: Record<string, string> = {};
    if (targetRemote !== BOS_DEFAULT_REMOTE) {
      const entry = readGitRemoteEntry(data, targetRemote);
      if (!entry) {
        throw new Error(`Remote '${targetRemote}' not found in git-remotes.json. Select a different source remote in your account settings.`);
      }
      const authType = entry.authType as "token" | "oauth" | "ssh" | undefined;
      // Log the exact resolution path (authType, provider, store key) — never the
      // secret itself — so a rejected credential is diagnosable from the log
      // instead of guessed at: is this even the credential the user thinks it is?
      const storeKey = authType === "oauth"
        ? `git_remote:oauth:${entry.provider ?? "(no provider set)"}`
        : `git_remote:token:${targetRemote}`;
      log(`Remote '${targetRemote}' auth: authType=${authType ?? "(none)"}, provider=${entry.provider ?? "(none)"}, credential store key='${storeKey}'`);

      if (authType === "ssh") {
        throw new Error(`Remote '${targetRemote}' uses SSH authentication which is not supported for Update Source from the bastion. Use token or OAuth auth.`);
      }
      const tokenResult = resolveRemoteToken(data, targetRemote, authType, entry.provider);
      if (tokenResult) {
        let token = tokenResult.token;
        // Refresh preemptively if expired or expiring within 2 minutes — same
        // buffer as BOS's own resolveAuth() in src/lib/gitops/auth.ts, so this
        // recovers a short-lived GitLab-style token without the user needing to
        // reconnect. No-op (skipped) for tokens with no recorded expiry, e.g. a
        // non-expiring GitHub OAuth App token.
        const expiringSoon = tokenResult.expiresAt !== undefined && tokenResult.expiresAt - Date.now() < 2 * 60_000;
        if (expiringSoon && authType === "oauth" && entry.provider) {
          const minutes = Math.round((Date.now() - (tokenResult.expiresAt ?? 0)) / 60_000);
          log(`Credential at '${storeKey}' is ${minutes > 0 ? `expired ${minutes} min ago` : "about to expire"} — refreshing …`);
          const refreshed = await refreshOAuthToken(data, entry.provider, containerOwner(cfg));
          if (refreshed.ok && refreshed.accessToken) {
            log("Refresh succeeded — using the new token");
            token = refreshed.accessToken;
          } else {
            log(`Refresh failed: ${refreshed.error}${refreshed.reconnectRequired ? " — reconnect in Settings → Integrations → Git Providers" : ""}. Falling back to the existing token.`);
          }
        } else {
          const expiryNote = tokenResult.expiresAt ? ` — expires in ${Math.round((tokenResult.expiresAt - Date.now()) / 60_000)} min` : " — no expiry recorded";
          log(`Credential found at '${storeKey}' (${tokenResult.token.length} chars)${expiryNote}`);
        }
        const cred = buildGitCredential(token);
        credArgs = cred.args;
        credEnv = cred.env;
      } else {
        log(`No credential found at '${storeKey}' — attempting unauthenticated fetch (will fail if the remote is private)`);
      }
    }

    // Stop the container BEFORE touching the filesystem. The live `next dev`
    // process keeps its watcher open and actively writes HMR/cache files under
    // .next/dev/ — deleting that directory while it's still running races the
    // process's own writes (rm lists a dir's contents, then rmdir's it; if
    // Next.js creates a new file in between, rmdir fails with ENOTEMPTY). git
    // fetch/checkout/reset on a live-watched worktree is equally unsafe, so the
    // stop happens before any of that too, not just before the .next/ wipe.
    log("Stopping container before touching the filesystem …");
    const info = await inspectContainer(containerName(username));
    if (info?.State.Running) await stopContainer(info.Id);

    log(`Fetching ${targetRemote}/${targetBranch} …`);

    // A shallow SOURCE cannot satisfy a full-history negotiation: the deployment
    // checkout the user's clone fetches from (`/bos-src`) is a depth-1 clone under
    // Dokploy, and a plain `git fetch` against it dies with
    //   error: Could not read <sha> / fatal: revision walk setup failed
    //   error: /bos-src did not send all necessary objects
    // `--depth=1` asks only for the tip, so there is no walk to fail. We only add
    // it when THIS clone is already shallow — passing it to a full clone would
    // truncate the user's history, which is a different kind of damage.
    let srcShallow = await isShallowRepo(git);
    // Pull needs a merge base, so try to earn one before giving up. This succeeds
    // once the source repo itself has history (see ensureSourceRepoHasHistory).
    if (mode === "pull" && srcShallow) {
      log("Checkout is shallow — fetching full history so a merge base exists …");
      if (await tryUnshallow(git, targetRemote, targetBranch, credArgs, credEnv, log)) {
        srcShallow = false;
        log("History restored — a merge is now possible");
      }
    }

    const fetchArgs = srcShallow
      ? ["fetch", "--depth=1", targetRemote, targetBranch]
      : ["fetch", targetRemote, targetBranch];
    if (srcShallow) log("Shallow checkout — fetching with --depth=1");

    try {
      const { stdout, stderr } = await git([...credArgs, ...fetchArgs], { env: credEnv, timeoutMs: 600_000 });
      if (stdout.trim()) log(`fetch stdout: ${stdout.trim()}`);
      if (stderr.trim()) log(`fetch stderr: ${stderr.trim()}`);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      log(`Fetch failed:\n${raw}`);
      if (raw.includes("couldn't find remote ref") || raw.includes("invalid refspec")) {
        throw new Error(`Branch '${targetBranch}' not found on remote '${targetRemote}'.`);
      }
      if (raw.includes("did not send all necessary objects") || raw.includes("revision walk setup failed")) {
        throw new Error(
          `git fetch failed because '${targetRemote}' is a shallow clone and cannot supply the connecting history.\n` +
          `Make the deployment's source checkout a full clone (or unshallow it) and retry.\n${raw}`,
        );
      }
      throw new Error(`git fetch failed:\n${raw}`);
    }
    log("Fetch succeeded");

    const fetchedCommit = (await git(["rev-parse", "FETCH_HEAD^{commit}"])).stdout.trim();
    log(`Fetched ${targetRemote}/${targetBranch} at ${fetchedCommit}`);

    if (mode === "pull") {
      // Merging needs a merge base, which a shallow clone does not have. Say so
      // plainly instead of letting git fail with "refusing to merge unrelated
      // histories" or a truncated-history merge that silently loses commits.
      if (srcShallow) {
        log("Refusing to pull — this checkout is a shallow clone, so there is no merge base");
        throw new Error(
          `Cannot pull: this instance's src/ has no history and could not be deepened, so there is no merge base.\n` +
          `Give '${targetRemote}' full history, or choose a source remote that can supply it, then retry.`,
        );
      }
      await integrateByPull(git, targetBranch, currentBranch, log);
    } else if (currentBranch !== targetBranch) {
      log(`Switching to ${targetBranch} (discarding any local state on it) …`);
      await git(["checkout", "-B", targetBranch, "FETCH_HEAD"]);
    } else {
      log("Already on target branch — resetting to FETCH_HEAD (local commits discarded) …");
      await git(["reset", "--hard", "FETCH_HEAD"]);
    }
    const commit = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (commit !== fetchedCommit) await git(["merge-base", "--is-ancestor", fetchedCommit, commit]);
    const result = { remote: targetRemote, branch: targetBranch, fetchedCommit, commit,
      changed: commit !== previousCommit || targetBranch !== currentBranch };
    log(`Checkout ${result.changed ? "updated" : "already current"} at ${commit}`);

    // Wipe the Next.js compilation cache. git reset --hard preserves gitignored
    // directories like .next/, and a stale Turbopack cache from the previous
    // installation can cause certain API routes to fail after an update. In the
    // sandbox too: removing a tree the user controls is no job for root.
    log("Clearing .next/ cache …");
    await run(["rm", "-rf", "--", ".next"]);
    log(".next/ cleared");
    return { info, result };
  });

  // No chown: every file the update wrote, it wrote as the container's account.
  log("Starting container …");
  if (info) {
    await startUserContainer(username, cfg);
  } else {
    await _reproStart(username, cfg);
  }
  log("Docker started the container; BrowserOS may still be building");
  return result;
}

/** Wipe src/ + worktrees, re-clone from bos-default, restart. Data is preserved. */
export async function reprovisionResetToDefault(username: string, cfg: Config): Promise<void> {
  const log = (msg: string) => logStore.append(username, `[reset-to-default] ${msg}`);
  log(`Resetting source to ${cfg.bosBaseRef} from ${cfg.bosRepoPath} …`);

  // Stop container before touching the filesystem.
  const info = await inspectContainer(containerName(username));
  if (info?.State.Running) await stopContainer(info.Id);

  // Wipe the source checkout and any branch worktrees (data/ is untouched).
  const src = srcDir(username, cfg);
  const worktrees = worktreesDir(username, cfg);
  log("Wiping src/ and worktrees/ …");
  fs.rmSync(worktrees, { recursive: true, force: true });
  freshSrcDir(src, cfg);

  // Fresh clone of the deployment's source, in the user's sandbox; its
  // "origin" renamed to the reserved name, and any user-registered remotes
  // lost in the wipe re-added (git-remotes.json lives in data/ and survives).
  log(`Cloning ${cfg.bosRepoPath} @ ${cfg.bosBaseRef} …`);
  const data = dataDir(username, cfg);
  await withUserSandbox(username, cfg, (sb) => cloneSrc(sb, cfg, data, log));
  log(`Clone done — remote set to "${BOS_DEFAULT_REMOTE}"`);

  // Restart (or create) the container.
  if (info) {
    await startUserContainer(username, cfg);
  } else {
    await _reproStart(username, cfg);
  }
  log("Container restarted — reset complete");
}

/** Wipe the node_modules volume and recreate the container on a fresh one
 *  (npm install happens on container start). src/ and data/ are bind mounts
 *  and are kept; the user's network stays. The container goes FIRST: Docker
 *  refuses (409) to remove a volume any container still mounts, stopped or
 *  not (tests/bastion/rebuild-nm.test.ts). */
export async function reprovisionRebuildNm(username: string, cfg: Config): Promise<void> {
  await removeUserContainer(username);
  await removeNmVolume(username);
  await createNmVolume(username);
  // The one start path: with the container gone it creates one, with this
  // Bastion's proof, on the user's own network.
  await startUserContainer(username, cfg);
}

/** Full deprovision + full reprovision. */
export async function reprovisionFull(username: string, cfg: Config): Promise<void> {
  await deprovisionUser(username, cfg, { wipeSrc: true, wipeData: true, wipeNm: true });
  await provisionUser(username, cfg);
}

async function _reproStart(username: string, cfg: Config): Promise<void> {
  // The one start path (docker.ts): creates the container when there is none.
  await startUserContainer(username, cfg);
}
