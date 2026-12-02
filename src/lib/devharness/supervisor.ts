import "server-only";
import { getLogContext } from "@/lib/logging/context";
import { logger } from "@/lib/logging/server-logger";

// Thin client the BOS app uses to talk to the Supervisor control plane
// (tools/supervisor). Enabled only when BOS_SUPERVISOR_URL is set (i.e. the app
// is running under the Supervisor); otherwise every call is a no-op. Source-edit
// developer harness runs fail closed when this client is disabled, so BOS never
// falls back to modifying the live checkout in place.

function baseUrl(): string {
  return (process.env.BOS_SUPERVISOR_URL || "").replace(/\/$/, "");
}

export function supervisorEnabled(): boolean {
  return !!baseUrl();
}

/** The Supervisor's own origin, or "" when BOS is not running under one.
 *
 *  The one origin that routes `/__supervisor/services/<id>/` — a service's own
 *  HTTP, reachable nowhere else (a version's Next port does not serve it). Any
 *  caller that needs to TALK to a service, rather than control a version, needs
 *  this. */
export function supervisorOrigin(): string {
  return baseUrl();
}

async function call(pathname: string, init?: RequestInit): Promise<Record<string, unknown> | null> {
  const u = baseUrl();
  if (!u) return null;
  // Forward the request's browser session id so the Supervisor attributes this
  // control action (e.g. a build) to the same session timeline as the chat.
  const sessionId = getLogContext().sessionId;
  const headers = {
    ...(init?.headers as Record<string, string> | undefined),
    ...(sessionId ? { "x-bos-session": sessionId } : {}),
  };
  try {
    const res = await fetch(`${u}/__supervisor/${pathname}`, { ...init, headers });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    // Every caller here treats `null` as "not running under the Supervisor"
    // — but BOS_SUPERVISOR_URL was set, so this is actually a genuine
    // request failure (the Supervisor crashed mid-request, a network blip,
    // etc), not "disabled". At minimum this must be visible instead of
    // silently collapsing into the same "disabled" signal every caller
    // already treats as a normal, expected no-op.
    logger().warn("devharness.supervisor", `request to /__supervisor/${pathname} failed`, { error: (err as Error)?.message ?? String(err) });
    return null;
  }
}

export function supervisorState(): Promise<Record<string, unknown> | null> {
  return call("state");
}

/** 071 FR-107: after an item moved from `from` to `to` (its absolute folders
 *  in canonical data), have the Supervisor point every data clone's install
 *  link still leading to `from` at `to`. The number relinked; throws with the
 *  Supervisor's reason. */
export async function supervisorRelinkItem(from: string, to: string): Promise<number> {
  const r = await call("items/relink", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, to }) });
  if (!r) throw new Error("Supervisor request failed for items/relink (see devharness.supervisor logs for detail)");
  if (r.ok === false) throw new Error(String(r.error ?? "relinking failed for an unknown reason"));
  return typeof r.relinked === "number" ? r.relinked : 0;
}

/** All git branches the Supervisor knows about. Returns null when not under the
 *  Supervisor. */
export function supervisorBranches(): Promise<Record<string, unknown> | null> {
  return call("branches");
}

/** Files changed on the preview vs base (committed in its worktree), so the
 *  assistant's gitStatus can see a preview even though the main checkout is clean.
 *  Returns null when not under the Supervisor. */
export function supervisorNextChanges(branch?: string): Promise<Record<string, unknown> | null> {
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : "";
  return call(`preview-changes${qs}`);
}

/** The pending candidate a `preview-changes` answer names — or, when the
 *  Supervisor could not read the branch's changes, `candidateError`: never
 *  `candidate: null` for that, which reads as "nothing pending" and sends the
 *  agent to re-apply an edit that is there (093). */
export function candidateOf(sup: Record<string, unknown> | null): { candidate: unknown; candidateError?: string } {
  if (sup && sup.ok === false) return { candidate: null, candidateError: String(sup.error ?? "the Supervisor could not read the branch's changes") };
  return { candidate: sup && sup.ok && sup.candidate ? sup.candidate : null };
}

/** A branch's provisioning answer, remembered per branch.
 *
 *  WHY THIS IS NOT JUST A CACHE. `begin` is not a lookup: it provisions the
 *  worktree and MOUNTS the branch's coupled repositories, which is git work in
 *  a single-threaded Supervisor. Nothing in BOS asked for it repeatedly on
 *  purpose — it is reached from `resolveInStore` -> `branchItemStoreRoot` on
 *  every spec file op, so rendering the Build Studio tree for twelve installed
 *  items provisioned the same branch FORTY-EIGHT times. Measured on the
 *  deployed box; ten tree loads cost 482 mounts.
 *
 *  Fixing it in one consumer was tried first and left the number at 48, which
 *  is the argument for putting it here: every consumer already shares this
 *  seam, and a per-consumer memo is a rule each new caller has to re-learn.
 *
 *  AN ANSWER, NOT A VERDICT. The paths in it are re-checked by the consumers
 *  that use them (branch-route.ts `mountedGitRoot` and spec-fs `branchItemStoreRoot` both check
 *  before trusting a mount), and `forgetBranch` is how one that finds them gone
 *  makes the next call ask again. Only a SUCCESSFUL begin is remembered: a
 *  failure cached would make one unreachable moment permanent for the life of
 *  the process.
 *
 *  The in-flight promise is what is stored, not its result, so the tree's own
 *  `Promise.all` fan-out collapses into one request rather than twelve. */
const beginMemo = new Map<string, Promise<Record<string, unknown> | null>>();

/** Forget a branch's provisioning, so the next `supervisorBegin` re-asks.
 *  Called by a consumer that found the remembered worktree or data clone
 *  missing — a discarded branch, or a preview torn down and rebuilt. */
export function forgetBranch(branch: string): void {
  beginMemo.delete(branch);
}

/** Tests only — module state outlives a single test. */
export function __resetBeginMemoForTest(): void {
  beginMemo.clear();
}

/** Provision the preview worktree (+ data clone) for a feature branch.
 *  Idempotent on the Supervisor's side, and memoised here (see `beginMemo`). */
export function supervisorBegin(branch: string): Promise<Record<string, unknown> | null> {
  const hit = beginMemo.get(branch);
  if (hit) return hit;
  const pending = call("begin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch }),
  }).then((res) => {
    // Remember only a real provisioning. `call()` returns null on a transport
    // failure and the Supervisor answers `{ok:false}` when its own git work
    // failed; either stuck in the map would be unrecoverable without a restart.
    if (!res || res.ok === false || typeof res.worktree !== "string" || !res.worktree) beginMemo.delete(branch);
    return res;
  }, (err) => {
    beginMemo.delete(branch);
    throw err;
  });
  beginMemo.set(branch, pending);
  return pending;
}

/**
 * `supervisorBegin`, but the real failure reason always survives instead of
 * getting collapsed into a generic "not mounted, maybe busy, retry" guess by
 * every caller: a network/parse failure (already logged by `call()` above),
 * an `{ok:false, error}` response (e.g. the Supervisor's own git fetch
 * failed), and a missing `worktree` field are all distinct thrown errors
 * carrying the actual cause. Callers still decide for themselves whether a
 * caught error should fail loudly (writes) or fall back with logging
 * (reads) — this only stops the cause itself from being thrown away.
 */
export async function supervisorBeginOrThrow(
  branch: string,
): Promise<{ worktree: string; dataDir: string; mountErrors?: Record<string, string> }> {
  const begun = await supervisorBegin(branch);
  if (!begun) {
    throw new Error(`Supervisor request failed for branch "${branch}" (see devharness.supervisor logs for detail)`);
  }
  if (begun.ok === false) {
    throw new Error(String(begun.error ?? "begin failed for an unknown reason"));
  }
  const worktree = typeof begun.worktree === "string" ? begun.worktree : "";
  if (!worktree) {
    throw new Error(`Supervisor returned no worktree for branch "${branch}"`);
  }
  // The preview's data clone, where the branch-coupled marketplace worktree is
  // mounted. Unlike `worktree` this is not fatal when absent — only item-owned
  // spec stores need it, and they raise their own, specific error (spec-fs's
  // branchItemStoreRoot) rather than breaking every other caller of begin.
  const dataDir = typeof begun.dataDir === "string" ? begun.dataDir : "";
  // The branch was created, but from a LOCAL base because the remote could not
  // be refreshed (offline, or an expired credential). Not fatal — a local edit
  // must not require the network — but not silent either: the branch starts
  // behind, and the surprise is owed to whoever asked for it.
  if (typeof begun.baseWarning === "string" && begun.baseWarning) {
    logger().warn("devharness.supervisor", "branch created from a stale local base", { branch, cause: begun.baseWarning });
  }
  return { worktree, dataDir, mountErrors: begun.mountErrors as Record<string, string> | undefined };
}

/** Build + health-gate the preview for a feature branch. */
export function supervisorBuild(branch: string): Promise<Record<string, unknown> | null> {
  return call("build", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branch }) });
}

// ── Project workspaces (053) ────────────────────────────────────────────────
//
// A WORKSPACE is an isolated checkout and nothing else: a worktree of a
// registered project's own repository, on a `prj/*` branch. It is deliberately
// a SEPARATE control surface from the preview routes above, not a flag on them
// — a preview additionally carries a running candidate build of BrowserOS (a
// data clone, a port, a process, a build state), and none of that has any
// meaning for a repository BOS drives but does not host.
//
// The Supervisor's `requireFeatureBranch` still refuses `prj/*` on every
// preview route, and `requireProjectBranch` refuses `bos/*` on every route
// here. Neither guard can be loosened to admit the other's branches, which is
// what makes the exclusion structural rather than a rule someone has to
// remember.

/** A workspace's provisioning answer, memoised per branch — for the same reason
 *  `beginMemo` exists above, and against the same fan-out. Build Studio's tree
 *  resolves a store root per row, and every one of those rows asks for the
 *  branch's git root; without this, rendering a project's tree would issue one
 *  `worktree add` probe per row. */
const workspaceMemo = new Map<string, Promise<Record<string, unknown> | null>>();

/** Forget a workspace's provisioning, so the next call re-asks. The twin of
 *  `forgetBranch`, for a consumer that found the remembered worktree gone. */
export function forgetWorkspace(branch: string): void {
  workspaceMemo.delete(branch);
}

/** Tests only — module state outlives a single test. */
export function __resetWorkspaceMemoForTest(): void {
  workspaceMemo.clear();
}

/** Provision (or resume) the project worktree for `branch` in repository
 *  `repoId`. Idempotent on the Supervisor's side, memoised here. */
export function supervisorWorkspaceBegin(branch: string, repoId: string): Promise<Record<string, unknown> | null> {
  const key = `${repoId}\u0000${branch}`;
  const hit = workspaceMemo.get(key);
  if (hit) return hit;
  const pending = call("workspace/begin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch, repoId }),
  }).then(
    (res) => {
      // Only a real provisioning is remembered: `call()` returns null on a
      // transport failure and the Supervisor answers `{ok:false}` when its own
      // git work failed; either stuck in the map would be unrecoverable without
      // a restart.
      if (!res || res.ok === false || typeof res.worktree !== "string" || !res.worktree) workspaceMemo.delete(key);
      return res;
    },
    (err) => {
      workspaceMemo.delete(key);
      throw err;
    },
  );
  workspaceMemo.set(key, pending);
  return pending;
}

/** `supervisorWorkspaceBegin`, with the real failure reason preserved rather
 *  than collapsed into a generic guess — the same contract as
 *  `supervisorBeginOrThrow`, and for the same reason: a write that cannot reach
 *  its worktree must say WHY, because "not mounted" and "GitLab auth failed"
 *  need different fixes and read identically once the cause is dropped. */
export async function supervisorWorkspaceBeginOrThrow(branch: string, repoId: string): Promise<{ worktree: string }> {
  const begun = await supervisorWorkspaceBegin(branch, repoId);
  if (!begun) {
    throw new Error(`Supervisor request failed for project branch "${branch}" (see devharness.supervisor logs for detail)`);
  }
  if (begun.ok === false) {
    throw new Error(String(begun.error ?? "workspace provisioning failed for an unknown reason"));
  }
  const worktree = typeof begun.worktree === "string" ? begun.worktree : "";
  if (!worktree) {
    throw new Error(`Supervisor returned no worktree for project branch "${branch}"`);
  }
  return { worktree };
}

/** Commit whatever the workspace holds onto its branch.
 *
 *  THE STEP THAT IS NOT THE BUILD (053 FR-003d). For a BrowserOS branch the
 *  commit of an agent's edits happens inside `buildAndStart`; a project has no
 *  build, so this is the only thing standing between a delegation's work and
 *  the next `worktree remove --force`. It is a route of its own rather than a
 *  step inside merge, because a run that is never merged must not lose
 *  everything — and most runs are never merged. */
export function supervisorWorkspaceCommit(branch: string): Promise<Record<string, unknown> | null> {
  return call("workspace/commit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branch }) });
}

/** Merge the project branch into its repository's own default branch, push,
 *  and tear the workspace down. */
export function supervisorWorkspaceMerge(branch: string): Promise<Record<string, unknown> | null> {
  forgetWorkspaceFor(branch);
  return call("workspace/merge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branch }) });
}

/** Drop the project branch and its worktree. Nothing of BrowserOS's is touched. */
export function supervisorWorkspaceDiscard(branch: string): Promise<Record<string, unknown> | null> {
  forgetWorkspaceFor(branch);
  return call("workspace/discard", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branch }) });
}

/** Drop every memo entry for `branch`, whichever repo it was keyed under. A
 *  merge or discard destroys the worktree the memo names, and a remembered path
 *  that no longer exists is worse than no memo at all. */
function forgetWorkspaceFor(branch: string): void {
  for (const key of [...workspaceMemo.keys()]) {
    if (key.endsWith(`\u0000${branch}`)) workspaceMemo.delete(key);
  }
}

// The app-content candidate (`supervisorAppBegin`, /__supervisor/app-begin) is
// retired. A marketplace is a branch-COUPLED repo like every spec store —
// it mounts as a worktree on the active `bos/*` feature branch and promotes or
// discards with the code — so there is no second, in-place branch scheme over
// it any more, and no separate promote/discard surface for app content.
