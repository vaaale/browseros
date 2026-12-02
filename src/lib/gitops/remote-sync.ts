import "server-only";
import { readRemoteConfigs, updateRemoteConfig, belongsToFilesystem } from "./remote-config";
import {
  fetchRepo,
  pushRepo,
  getCurrentBranch,
  getMergeBase,
  isAncestor,
  fastForwardMerge,
  rebaseOntoRemote,
  isShallowRepo,
  unshallowRepo,
  adoptRemote,
  runGitCommand,
  gitIdentityEnv,
  gitOrThrow,
  workingTreeStatus,
  type GitError,
} from "./git-ops";
import { resolveAuth, authTypeFor } from "./auth";
import { gitLock } from "./lock";
import { gitLogger } from "./logging";
import { SOURCE_FS_ID, type GitFsInstance } from "./filesystems";
import { reconcile, type ReconcileOutcome } from "./reconcile";
import { findActiveSessionForRepo } from "./sessions/store";
import type { RepoKind } from "./sessions/types";
import { supervisorEnabled } from "@/lib/devharness/supervisor";
import { updateHostedItems } from "@/system/items/update";
import { describeItemUpdate, type ItemUpdateResult } from "@/system/items/update-summary";
import { ItemCodeChangeConsentError } from "@/system/items/origin-opt-in";
import { listWritableMarketplaces } from "@/lib/marketplace/writable";

// Pull and Push against one remote of one GitFS instance — the logic behind
// Settings → Repositories (and Settings → Versions → Git Remotes). Lifted out
// of /api/git-remotes so the route is a thin delegate and this is testable
// without a NextRequest. Each returns the HTTP status and JSON body the route
// sends verbatim.
//
// An automatic rebase conflict returns the exact local and remote commits
// for the user to review. Only the explicit agent choice opens a session
// through the shared reconciliation pipeline.

export interface RemoteSyncTarget {
  repoPath: string;
  fsId: string;
  /** Undefined only for the source repo when no filesystem was named. */
  instance?: GitFsInstance;
}

export interface RemoteSyncOutcome {
  status: number;
  body: Record<string, unknown>;
}

const ok = (body: Record<string, unknown>): RemoteSyncOutcome => ({ status: 200, body });

function failure(code: string, message: string, suggestion?: string): RemoteSyncOutcome {
  return { status: 400, body: { error: { code, message, suggestion } } };
}

type ConflictHeads = { ours: string; theirs: string; localBranch: string };
export type RemoteConflictChoice = ConflictHeads & { choice: "theirs" | "agent" };

async function revision(repoPath: string, ref: string): Promise<string> {
  const resolved = await runGitCommand(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repoPath });
  if (resolved.exitCode !== 0) throw new Error(resolved.stderr || `Cannot resolve ${ref}.`);
  return resolved.stdout.trim();
}

async function conflictHeads(repoPath: string, remoteRef: string): Promise<ConflictHeads> {
  return { ours: await revision(repoPath, "HEAD"), theirs: await revision(repoPath, remoteRef), localBranch: await getCurrentBranch(repoPath) };
}

async function dirtyCheckout(repoPath: string): Promise<RemoteSyncOutcome | undefined> {
  const status = await workingTreeStatus(repoPath);
  if (!status) return undefined;
  return failure("WORKTREE_NOT_CLEAN", `Local changes or untracked files must be preserved before continuing:\n${status}`,
    "Commit your local changes or move the untracked files to a backup outside this checkout, then retry. Nothing was removed or stashed.");
}

async function existingResolution(repoPath: string): Promise<RemoteSyncOutcome | undefined> {
  const session = await findActiveSessionForRepo(repoPath);
  return session && ok({ ok: true, merged: false, escalated: true, sessionId: session.id, devopsConversationId: session.conversationId,
    message: "A conflict resolution is already open for this repository." });
}

function offerConflict(conflict: ConflictHeads, ahead: number, behind: number): RemoteSyncOutcome {
  return ok({ ok: true, merged: false, conflict, ahead, behind, message: "Choose how to resolve the conflicting changes. No agent has been started." });
}

async function mergePreferringRemote(repoPath: string, commit: string): Promise<void> {
  const result = await runGitCommand(["merge", "--no-edit", "--no-overwrite-ignore", "-X", "theirs", commit], { cwd: repoPath, env: await gitIdentityEnv(repoPath) });
  if (result.exitCode === 0) return;
  const merge = await runGitCommand(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { cwd: repoPath });
  if (merge.exitCode === 0) await gitOrThrow(["merge", "--abort"], { cwd: repoPath });
  throw new Error(`Git could not resolve the conflict by preferring remote changes: ${result.stderr || result.stdout}`);
}

/** A Pull that moved BrowserOS's OWN checkout, under a Supervisor: that
 *  checkout is what base's server runs from (getSourceRepoRoot is the main
 *  worktree, from any version), and a production base serves a BUILD of it —
 *  so base goes on serving the old commit until it is redeployed. The answer
 *  says so; the Pull dialog runs the Supervisor's `base/redeploy`
 *  (redeployBaseAndWait) — from the browser, because it stops base, and base
 *  is what is answering this request. Unsaid, base served a build twenty
 *  seconds older than the commit git named, and an app's Voice button never
 *  appeared (tests/gitops/source-pull-redeploys-base.test.ts). */
function movedSource(fsId: string, message: string, items: ItemUpdateResult): Record<string, unknown> {
  if (fsId !== SOURCE_FS_ID || !supervisorEnabled()) return withItemUpdate(message, items);
  return { message: `${message} BrowserOS now rebuilds to run it — it is unavailable for a few minutes.`, redeployBase: true };
}

/** A Pull or Adopt that moved a repository hosting installed items — the
 *  user's own marketplaces (034, 071) — went through THE item update
 *  (src/system/items/update.ts), as the Marketplace's sync does: the answer
 *  carries what it did, and its message says what needs the user. */
function withItemUpdate(message: string, items: ItemUpdateResult): Record<string, unknown> {
  const reloaded = items.reloaded.length ? ` Reloaded the plugin${items.reloaded.length === 1 ? "" : "s"} of ${items.reloaded.join(", ")}.` : "";
  const attention = describeItemUpdate(items);
  return { ...items, message: `${message}${reloaded}${attention ? ` ${attention}` : ""}` };
}

/** The item update refused to move the repository: changed item code needs a
 *  consent this page cannot ask for. Refused by name, nothing moved — never a
 *  silent move past it (057 Q-10). */
function consentRefusal(e: ItemCodeChangeConsentError, what: string): RemoteSyncOutcome {
  return {
    status: 409,
    body: {
      error: {
        code: e.code,
        message: `${e.message} Settings → Repositories cannot ask for it, so nothing was ${what}.`,
        suggestion: "Update it from the Marketplace, which asks.",
      },
      marketplaceId: e.marketplaceId,
      items: e.items,
    },
  };
}

/** What kind of repository a GitFS id names — looked up, never inferred from
 *  the id's spelling: the user's marketplaces are named by the user (071). */
async function repoKindFor(fsId: string): Promise<RepoKind> {
  if (fsId === SOURCE_FS_ID) return "source";
  if ((await listWritableMarketplaces()).some((m) => m.id === fsId && m.isRepo)) return "marketplace";
  if (fsId.includes("specs")) return "user-specs";
  return "vfs-mount";
}

/** Open the shared agent session only after the user selects it. */
async function escalateRebaseConflict(args: {
  repoPath: string;
  fsId: string;
  remote: string;
  branch: string;
  ahead: number;
  behind: number;
  operationLabel: string;
  context: string;
  conflict: ConflictHeads;
  /** The repository the request already resolved — undefined only for the
   *  source repo, which has no GitFS instance of its own. */
  instance?: GitFsInstance;
}): Promise<RemoteSyncOutcome> {
  const { repoPath, fsId, remote, branch, ahead, behind, operationLabel, context, instance } = args;
  let notify!: (outcome: ReconcileOutcome) => void;
  const started = new Promise<ReconcileOutcome>((resolve) => { notify = resolve; });
  const finished = reconcile({
    repoPath,
    sourceRef: args.conflict.theirs,
    strategy: "merge",
    repoKind: await repoKindFor(fsId),
    repoRoot: instance?.root ?? repoPath,
    repoLabel: instance?.label ?? fsId,
    mode: "working-tree",
    operationLabel,
    escalationContext: context,
    completion: { kind: "merge", strategy: "merge", stagedOnly: true },
    reviewedConflict: args.conflict,
    onEscalate: (devopsConversationId, sessionId) => notify({ status: "escalated", rollbackTag: "", sessionId, devopsConversationId }),
  });
  // The existing pipeline owns the session, timeout and item-update completion.
  // The browser gets the session ID, not a request parked for the agent's run.
  const outcome = await Promise.race([started, finished]);

  if (outcome.sessionId) {
    return ok({
      ok: true,
      merged: false,
      escalated: true,
      sessionId: outcome.sessionId,
      devopsConversationId: outcome.devopsConversationId,
      sessionStatus: outcome.sessionStatus,
      rollbackTag: outcome.rollbackTag,
      ahead,
      behind,
      message: outcome.error?.message ?? `Conflict agent selected for '${remote}/${branch}'. Open the resolution to follow its progress.`,
    });
  }
  return failure(outcome.error?.code ?? "CONFLICT_START_FAILED", outcome.error?.message ?? "Could not start conflict resolution.", outcome.error?.suggestion);
}

/** Pull: fetch, then fast-forward or rebase when safe. Return a choice on
 * conflict, or `unrelatedHistory` when the remote shares no ancestor. */
export async function pullRemote(target: RemoteSyncTarget, name: string | undefined, decision?: RemoteConflictChoice): Promise<RemoteSyncOutcome> {
  const { repoPath, fsId, instance } = target;
  if (!name) return failure("MISSING_PARAMS", "name is required.");

  const configs = readRemoteConfigs();
  const config = configs.find((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === name);
  if (!config) return failure("REMOTE_NOT_FOUND", `Remote '${name}' not found.`);

  const auth = await resolveAuth(name, authTypeFor(config), config.provider);
  const targetBranch = config.defaultBranch || (await getCurrentBranch(repoPath));

  const lock = gitLock();
  return await lock.withLock(repoPath, "api.git_pull", async (release) => {
    try {
      const active = await existingResolution(repoPath);
      if (active) return active;
      // BrowserOS's own checkout is periodically re-cloned shallow by the
      // deployment platform (see docs/dev/deployment.md) — unshallow first
      // so the ahead/behind check below can actually prove ancestry,
      // mirroring the same recovery step the "push" case above falls back
      // to on a rejected push.
      if (await isShallowRepo(repoPath)) {
        await unshallowRepo(repoPath, name, auth ?? undefined);
      }
      const ab = await fetchRepo(repoPath, name, targetBranch, auth ?? undefined);
      updateRemoteConfig(name, { lastFetched: new Date().toISOString(), lastStatus: "connected", lastError: undefined }, fsId);

      if (decision) {
        const conflict = await conflictHeads(repoPath, `${name}/${targetBranch}`);
        if (conflict.ours !== decision.ours || conflict.theirs !== decision.theirs || conflict.localBranch !== decision.localBranch) {
          return failure("STALE_CONFLICT", "The local or remote commit changed. Retry Pull to review the current conflict.");
        }
      }
      const mergeBase = await getMergeBase(repoPath, name, targetBranch);
      if (mergeBase === null) {
        gitLogger().info({ op: "api.git_pull", remote: name, success: true });
        return ok({
          ok: true,
          unrelatedHistory: true,
          ahead: ab.ahead,
          behind: ab.behind,
          message: `'${name}' has no shared history with this store.`,
        });
      }

      if (ab.behind === 0) {
        return ok({ ok: true, merged: false, ahead: ab.ahead, behind: 0, message: "Already up to date." });
      }

      // Whatever moves the checkout from here on moves it inside THE item
      // update: a repository that hosts installed items (a marketplace) asks
      // consent for changed item code first, and runs the new code after.
      const update = <T>(move: () => Promise<T>) =>
        updateHostedItems(repoPath, { target: `${name}/${targetBranch}`, source: fsId }, move);

      const canFastForward = await isAncestor(repoPath, "HEAD", `${name}/${targetBranch}`);
      const dirty = await dirtyCheckout(repoPath);
      if (dirty) return dirty;
      if (await getCurrentBranch(repoPath) === "HEAD") return failure("DETACHED_HEAD", "Check out the local branch you intend to update first.");
      if (decision?.choice === "theirs") {
        const { items } = await update(() => mergePreferringRemote(repoPath, decision.theirs));
        return ok({ ok: true, merged: true, ...movedSource(fsId, `Merged '${name}/${targetBranch}', preferring remote changes where they conflict.`, items) });
      }
      if (decision?.choice === "agent") {
        await release();
        return await escalateRebaseConflict({ repoPath, fsId, instance, remote: name, branch: targetBranch,
          ahead: ab.ahead, behind: ab.behind, operationLabel: "pull", context: "The user selected agent resolution for this pull.", conflict: decision });
      }
      if (canFastForward) {
        const { items } = await update(() => fastForwardMerge(repoPath, name, targetBranch));
        gitLogger().info({ op: "api.git_pull", remote: name, success: true });
        return ok({ ok: true, merged: true, ...movedSource(fsId, `Fast-forwarded to '${name}/${targetBranch}'.`, items) });
      }

      // True divergence (local has unique commits AND the remote gained
      // unique commits): try a rebase first — it replays local commits on
      // top of the remote's tip without discarding either side's history,
      // so a plain (non-force) push succeeds afterward. Ask the user how
      // to proceed only if the automatic rebase finds a conflict.
      const { moved: rebaseResult, items } = await update(() => rebaseOntoRemote(repoPath, name, targetBranch));
      if (rebaseResult.status === "success") {
        gitLogger().info({ op: "api.git_pull", remote: name, success: true });
        return ok({
          ok: true,
          merged: true,
          rebased: true,
          ...movedSource(fsId, `Rebased ${ab.ahead} local commit(s) onto '${name}/${targetBranch}' — push to publish them.`, items),
        });
      }

      gitLogger().warn({ op: "api.git_pull", remote: name, error: { code: "REBASE_CONFLICT", message: "automatic rebase hit conflicts" } });
      return offerConflict(await conflictHeads(repoPath, `${name}/${targetBranch}`), ab.ahead, ab.behind);
    } catch (e) {
      if (e instanceof ItemCodeChangeConsentError) {
        gitLogger().warn({ op: "api.git_pull", remote: name, error: { code: e.code, message: e.message } });
        return consentRefusal(e, "pulled");
      }
      updateRemoteConfig(name, { lastStatus: "error", lastError: (e as Error).message }, fsId);
      gitLogger().error({ op: "api.git_pull", remote: name, error: { code: "GIT_FETCH_FAILED", message: (e as Error).message } });
      return failure("GIT_FETCH_FAILED", (e as Error).message);
    } finally {
      await release();
    }
  });
}

/** Adopt: replace the local content with `<remote>/<branch>` — offered when
 *  a Pull found `unrelatedHistory`. The previous content is kept on a backup
 *  branch (adoptRemote). A repository hosting installed items is adopted
 *  inside THE item update, like a Pull. */
export async function adoptRemoteContent(
  target: RemoteSyncTarget,
  { name, branch }: { name?: string; branch?: string },
): Promise<RemoteSyncOutcome> {
  const { repoPath, fsId } = target;
  if (!name) return failure("MISSING_PARAMS", "name is required.");

  const configs = readRemoteConfigs();
  const config = configs.find((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === name);
  if (!config) return failure("REMOTE_NOT_FOUND", `Remote '${name}' not found.`);

  const targetBranch = (branch?.trim()) || config.defaultBranch || (await getCurrentBranch(repoPath));
  const auth = await resolveAuth(name, authTypeFor(config), config.provider);

  const lock = gitLock();
  return await lock.withLock(repoPath, "api.git_adopt_remote", async (release) => {
    try {
      // Re-fetch to make sure the remote-tracking ref is current.
      await fetchRepo(repoPath, name, targetBranch, auth ?? undefined);
      const { moved, items } = await updateHostedItems(repoPath, { target: `${name}/${targetBranch}`, source: fsId }, () =>
        adoptRemote(repoPath, name, targetBranch),
      );
      updateRemoteConfig(name, { lastFetched: new Date().toISOString(), lastStatus: "connected", lastError: undefined }, fsId);
      gitLogger().info({ op: "api.git_adopt_remote", remote: name, success: true });
      return ok({
        ok: true,
        backupBranch: moved.backupBranch,
        ...withItemUpdate(`Adopted '${name}/${targetBranch}'. Your previous content is preserved on branch '${moved.backupBranch}'.`, items),
      });
    } catch (e) {
      if (e instanceof ItemCodeChangeConsentError) {
        gitLogger().warn({ op: "api.git_adopt_remote", remote: name, error: { code: e.code, message: e.message } });
        return consentRefusal(e, "adopted");
      }
      gitLogger().error({ op: "api.git_adopt_remote", remote: name, error: { code: "GIT_ADOPT_FAILED", message: (e as Error).message } });
      return failure("GIT_ADOPT_FAILED", (e as Error).message);
    } finally {
      await release();
    }
  });
}

/** Push, recovering a plain rejection the way Pull does — unshallow, fetch,
 *  rebase, push again — before surfacing an error. */
export async function pushRemote(
  target: RemoteSyncTarget,
  { name, branch, force, forceLease }: { name?: string; branch?: string; force?: boolean; forceLease?: string },
): Promise<RemoteSyncOutcome> {
  const { repoPath, fsId } = target;
  if (!name) return failure("MISSING_PARAMS", "name is required.");

  const configs = readRemoteConfigs();
  const config = configs.find((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === name);
  if (!config) return failure("REMOTE_NOT_FOUND", `Remote '${name}' not found.`);

  const auth = await resolveAuth(name, authTypeFor(config), config.provider);
  const targetBranch = branch || config.defaultBranch || (await getCurrentBranch(repoPath));

  const lock = gitLock();
  return await lock.withLock(repoPath, "api.git_push", async (release) => {
    try {
      const active = await existingResolution(repoPath);
      if (active) return active;
      const sourceBranch = await getCurrentBranch(repoPath);
      if (sourceBranch === "HEAD") return failure("DETACHED_HEAD", "Check out the local branch you intend to push first.");
      if (force === true) {
        const dirty = await dirtyCheckout(repoPath);
        if (dirty) return dirty;
      }
      await pushRepo(repoPath, name, targetBranch, auth ?? undefined, { force: force === true, sourceBranch, forceLease });
      updateRemoteConfig(name, { lastPushed: new Date().toISOString(), lastStatus: "connected", lastError: undefined }, fsId);
      gitLogger().info({ op: force === true ? "api.git_push.force" : "api.git_push", remote: name, success: true });
      return ok({ ok: true, message: `${force === true ? "Force-p" : "P"}ushed '${sourceBranch}' to '${name}/${targetBranch}'.` });
    } catch (e) {
      const pushError = e as GitError;
      let recoveryError: string | undefined;

      // A plain push can be rejected as non-fast-forward even when
      // nothing truly conflicts: BrowserOS's own checkout is
      // periodically re-cloned shallow by the deployment platform
      // (Dokploy re-clones `code/` with `--depth 1` on every redeploy —
      // see docs/dev/deployment.md), which leaves git unable to prove
      // the local branch descends from the remote's. Recover the same
      // way "Pull" already does — unshallow if needed, fetch, rebase —
      // and retry once before surfacing an error.
      if (force !== true && pushError.code === "GIT_NON_FAST_FORWARD") {
        try {
          const dirty = await dirtyCheckout(repoPath);
          if (dirty) return dirty;
          if (await isShallowRepo(repoPath)) {
            await unshallowRepo(repoPath, name, auth ?? undefined);
          }
          const ab = await fetchRepo(repoPath, name, targetBranch, auth ?? undefined);
          const mergeBase = await getMergeBase(repoPath, name, targetBranch);
          if (mergeBase === null) {
            gitLogger().info({ op: "api.git_push.recover", remote: name, success: true });
            return ok({
              ok: true,
              unrelatedHistory: true,
              ahead: ab.ahead,
              behind: ab.behind,
              message: `'${name}' has no shared history with this store.`,
            });
          }

          const { moved: rebaseResult } = await updateHostedItems(repoPath, { target: `${name}/${targetBranch}`, source: fsId },
            () => rebaseOntoRemote(repoPath, name, targetBranch));
          if (rebaseResult.status === "success") {
            await pushRepo(repoPath, name, targetBranch, auth ?? undefined, { sourceBranch: await getCurrentBranch(repoPath) });
            updateRemoteConfig(name, { lastPushed: new Date().toISOString(), lastStatus: "connected", lastError: undefined }, fsId);
            gitLogger().info({ op: "api.git_push.recover", remote: name, success: true });
            return ok({ ok: true, rebased: true, message: `Rebased local commit(s) onto '${name}/${targetBranch}' and pushed.` });
          }

          // The same choice as Pull: the user decides before an agent starts.
          gitLogger().warn({ op: "api.git_push.recover", remote: name, error: { code: "REBASE_CONFLICT", message: "automatic rebase hit conflicts" } });
          return offerConflict(await conflictHeads(repoPath, `${name}/${targetBranch}`), ab.ahead, ab.behind);
        } catch (e) {
          // Recovery itself failed (the retried push was rejected again,
          // the fetch failed, the rebase errored). Its cause is reported
          // WITH the original rejection: the first error is the one
          // recovery exists to get past, so on its own it says nothing
          // about why the push still did not happen.
          recoveryError = (e as Error).message;
          gitLogger().error({ op: "api.git_push.recover", remote: name, error: { code: "GIT_PUSH_RECOVERY_FAILED", message: recoveryError } });
        }
      }

      const message = recoveryError
        ? `${pushError.message}\nAutomatic recovery (fetch, rebase, push again) also failed: ${recoveryError}`
        : pushError.message;
      updateRemoteConfig(name, { lastStatus: "error", lastError: message }, fsId);
      gitLogger().error({ op: "api.git_push", remote: name, error: { code: "GIT_PUSH_FAILED", message } });
      return failure(pushError.code ?? "GIT_PUSH_FAILED", message, pushError.suggestion);
    } finally {
      await release();
    }
  });
}
