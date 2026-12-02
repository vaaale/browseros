import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SPECS_ROOT, CANONICAL_DATA } from "./config.mjs";
import { listWritableMarketplaces, WRITABLE_DIR } from "./marketplaces.mjs";
import { git, refExists, mutate, GIT_IDENTITY, deleteMergedBranch, deleteBranchForDiscard } from "./gitutil.mjs";
import { reconcileViaApi, requireReconciled } from "./reconcile-client.mjs";

/** The reconcile pipeline call, behind a seam so the escalation/merge outcomes
 *  can be driven in a test without a live BOS. Same `_set…ForTests` convention
 *  as the rest of the supervisor. */
let reconcileImpl = reconcileViaApi;
export function _setReconcileForTests(fn) {
  reconcileImpl = fn || reconcileViaApi;
}
import { runAutoPush, fastForwardFromAutoPushRemote } from "./push.mjs";
import { slog } from "./log.mjs";

const exec = promisify(execFile);

// ---------------------------------------------------------------------------
// CoupledRepo abstraction (020-branch-coupled-specs, retrofitted onto the
// user's marketplaces). One feature = one branch name across the BOS repo AND
// every coupled repo (the spec stores and the marketplace its scope names, 071).
// A coupled repo is mounted
// into a preview as a GIT WORKTREE checked out on the feature branch;
// promote merges every one of them (code + every coupled repo) as a single
// logical operation, discard drops every one of them. This replaces the
// previously hand-duplicated spec-store pair (mountSpecStores/
// commitSpecStores/specStoreConflicts/promoteSpecStores/discardSpecStores)
// and the old local-marketplace pair (mountUserApps/commitUserApps/userAppsConflicts/
// promoteUserApps/discardUserApps) with ONE implementation, parameterized by
// repo — one place to get merge/cleanup error-handling right instead of two
// hand-copied near-duplicates that could (and did) silently drift apart.
//
// @typedef {{id:string, root:string, kind:"spec-store"|"marketplace"|"project"}} CoupledRepo

async function symbolicRefOrNull(root) {
  try {
    return await git(["symbolic-ref", "--short", "HEAD"], root);
  } catch {
    // Detached HEAD (symbolic-ref has nothing to report) — a documented,
    // expected condition, not a failure worth recording; callers treat "no
    // symbolic ref" as "primary checkout is busy/unavailable for a direct
    // merge" and fall back to the plumbing-merge path below.
    return null;
  }
}

/** Where a direct merge for this repo would land, and whether the primary
 *  checkout is busy — in which case merging must go through git plumbing
 *  instead of touching the working tree.
 *
 *  Every coupled repo (spec stores AND marketplaces) now has exactly ONE branch
 *  scheme over it: the feature-branch coupling this module implements. The
 *  old app-candidate mechanism used to check the apps repo out onto a second,
 *  in-place branch, which needed a `liveCheckoutOwners` registry here so a
 *  concurrent promote wouldn't flip branches on the directory BASE was
 *  live-serving from. With that mechanism retired there is no second owner
 *  to coordinate with, so "busy" reduces to the one genuine case: a detached
 *  HEAD, where there is no branch to merge into directly. */
/** The repo's own default branch, for when HEAD cannot say.
 *
 *  `origin/HEAD` first (what the remote calls default), then whichever of the
 *  conventional names actually EXISTS. The literal "master" this replaces was a
 *  guess, and a wrong one: the user's marketplace had no master — its default is
 *  `main` — so a detached HEAD there made both callers fail with
 *  `fatal: invalid reference: master`, one of them (mountCoupled) while cutting
 *  the branch a marketplace change lives on. */
export async function defaultBranchOf(root) {
  const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root).catch(() => null);
  if (head) {
    const name = head.replace(/^origin\//, "");
    if (await refExists(root, `refs/heads/${name}`)) return name;
  }
  for (const name of ["main", "master"]) {
    if (await refExists(root, `refs/heads/${name}`)) return name;
  }
  // Last resort: any local branch at all. Naming one that exists is always
  // better than naming one that does not — and if there are none, say so
  // rather than hand a caller a ref that cannot resolve.
  const any = (await git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"], root).catch(() => ""))
    .split("\n").map((l) => l.trim()).filter(Boolean);
  if (any.length) {
    slog("warn", "specs", `${root}: no origin/HEAD and no main/master — falling back to "${any[0]}"`);
    return any[0];
  }
  throw new Error(`${root} has no branches; cannot determine a default to branch from or merge into.`);
}

async function coupledMergeTarget(repo) {
  const cur = await symbolicRefOrNull(repo.root);
  return { busy: !cur, base: cur ?? (await defaultBranchOf(repo.root)) };
}

/** The git repo a store root belongs to: itself, or one level up.
 *
 *  Ported from `nearestRepoRoot` in src/lib/specs/stores.ts, whose bound and
 *  reasoning this mirrors deliberately — a store that IS its own repo matches on
 *  the first step, while a registered project keeps its specs where the
 *  framework's CLI expects them (`<repo>/openspec`, `<repo>/specs`) so the repo
 *  is one level up. */
/** The filesystem's "nothing at that path" — the only failure discovery may
 *  read as an absence. Mirrors `isAbsence` in src/lib/specs/stores.ts: the two
 *  discoveries implement one contract and must answer alike. */
function isAbsence(err) {
  return err?.code === "ENOENT" || err?.code === "ENOTDIR";
}

async function hasGitDir(dir) {
  try {
    await fs.access(path.join(dir, ".git"));
    return true;
  } catch (err) {
    if (isAbsence(err)) return false;
    throw err;
  }
}

async function nearestRepoRoot(storeRoot) {
  let dir = storeRoot;
  for (let up = 0; up <= 1; up++) {
    if (await hasGitDir(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

// A store = an entry under SPECS_ROOT carrying a manifest, belonging to a git
// repo at or just above it.
//
// THIS IS THE SAME RULE AS src/lib/specs/stores.ts and has to stay that way:
// what BOS treats as a store and what the Supervisor mounts for a feature branch
// must be the same set, or a store BOS will happily write to has nowhere to
// write. The two copies drifted, and both halves of the drift were silent:
//
//   - `e.isDirectory()` is FALSE for a symlink (readdir does not follow), and a
//     store is routinely a symlink into a repo kept outside the data dir — which
//     is how BOS_SPECS_ROOT points at stores elsewhere. Every store in such a
//     deployment was skipped, so NOTHING was ever mounted and every
//     branch-coupled write fell back or failed, with no error naming a store.
//   - Requiring `.git` INSIDE the store root skipped any store that is a
//     SUBDIRECTORY of its repo — exactly the shape 050 introduced for registered
//     repositories, whose specs live at `<repo>/specs` or `<repo>/openspec`.
//
// `root` is the REPO (what `git worktree add` runs in); `offset` is the store's
// path within it, so a mount can be addressed back down to the store itself.
export async function listSpecStores() {
  let entries;
  try {
    entries = await fs.readdir(SPECS_ROOT, { withFileTypes: true });
  } catch (e) {
    // No specs root provisioned yet is no stores. Anything else (permissions,
    // a broken mount) is "could not check" — and it is THROWN, not logged:
    // coupledReposFor builds a promote's coupled repos from this list, so
    // answering [] promoted a feature without merging its specs.
    if (isAbsence(e)) return [];
    throw new Error(`cannot read the spec stores in ${SPECS_ROOT}: ${e?.message || e}`);
  }
  const stores = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const link = path.join(SPECS_ROOT, e.name);
    // Resolve through the link before deciding anything: walking up from the
    // link's own location would climb the data dir instead of the real repo.
    let storeRoot;
    try {
      storeRoot = await fs.realpath(link);
      if (!(await fs.stat(storeRoot)).isDirectory()) continue;
      await fs.access(path.join(storeRoot, "spec-store.json"));
    } catch (err) {
      // No manifest, or a dangling link: not a store — the normal case for
      // anything else in here. A store BOS cannot REACH is not that.
      if (isAbsence(err)) continue;
      throw new Error(`cannot read spec store "${e.name}" (${link}): ${err?.message || err}`);
    }
    const root = await nearestRepoRoot(storeRoot);
    if (!root) {
      // A manifest with no repo anywhere near it is a real misconfiguration, not
      // a normal "not a store" — and it ends as specs that silently never mount.
      slog("warn", "specs", `store "${e.name}" has a manifest but no git repo at or above ${storeRoot}`);
      continue;
    }
    // `owner`/`writable` decide whether this store may EVER be branched.
    // bos-system-specs is documented read-only and was getting `bos/*` branches
    // created in it anyway — wrong on its face, and invisible until someone
    // looked at a branch list.
    let owner = "user";
    let writable = true;
    try {
      const m = JSON.parse(await fs.readFile(path.join(storeRoot, "spec-store.json"), "utf8"));
      if (typeof m.owner === "string") owner = m.owner;
      if (typeof m.writable === "boolean") writable = m.writable;
    } catch (err) {
      // The manifest was readable a moment ago (the access check above), so a
      // failure here is real. Defaulting to writable would re-enable branching a
      // store BOS must not touch.
      slog("warn", "specs", `store "${e.name}": could not read spec-store.json (${err?.message || err}) — treating as read-only`);
      writable = false;
    }
    stores.push({ id: e.name, root, storeRoot, offset: path.relative(root, storeRoot), kind: "spec-store", owner, writable });
  }
  return stores;
}

/** The spec-store worktrees ACTUALLY mounted under `<worktree>/specs/`, read
 *  from disk.
 *
 *  For teardown only. A cleanup path must protect what is really there, not
 *  what the branch's scope says should be there: a mount made under an older
 *  scope, or by an older build, still holds uncommitted work, and a scoped list
 *  would walk straight past it and `fs.rm` it.
 *
 *  This REPLACED an unscoped `specStoreReposFor(worktree)` that returned every
 *  store on disk and was used for mounting too — which is how `beginPreview`
 *  kept creating `bos/*` in every registered repository long after
 *  `coupledReposFor` was scoped. There is now no way to ask this module for "all
 *  the stores, mount destinations included" and get a mountable list back. */
export async function mountedSpecStoresIn(worktree) {
  const dir = path.join(worktree, "specs");
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    // No `specs/` is the ordinary case (a branch that never touched specs).
    // Anything else means we are about to delete a directory we could not
    // inspect, so it has to be said out loud.
    if (e?.code !== "ENOENT") slog("error", "specs", `could not list mounted spec stores in ${dir} — removing it without safety-committing them: ${e?.message || e}`);
    return [];
  }
  const mounted = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dst = path.join(dir, e.name);
    if (!(await fs.access(path.join(dst, ".git")).then(() => true).catch(() => false))) continue;
    mounted.push({ id: e.name, kind: "spec-store", dst });
  }
  return mounted;
}

/** The ONE scope file: canonical data, always.
 *
 *  It is deliberately NOT the preview's data clone. `provisionClone` snapshots
 *  canonical data once and then returns early forever (so a preview's own data
 *  survives a restart), which made every coupling decision read a frozen copy:
 *  re-scoping a branch never took effect, and a clone older than the scope fell
 *  back to "unscoped" — for a `repository`-scoped branch that silently drops the
 *  one repo holding the work out of the promote set, and `promoteCoupled` then
 *  skips every repo it IS handed because none of them has the branch. The work
 *  ends up stranded on a branch nobody merges, with no error anywhere.
 *
 *  A branch's scope is a global fact about that branch, written by the base
 *  server; only its RUNTIME state belongs to the clone. */
function scopesFile() {
  return path.join(CANONICAL_DATA, "system", "branch-scopes.json");
}

/** What a branch is FOR, from `data/system/branch-scopes.json` (branch-scope.ts).
 *
 *  Absent is a real and ordinary state — a branch created before scoping
 *  existed, or by a path that does not record one — so it is REPORTED rather
 *  than guessed at. See `coupledReposFor` for what absence then means. */
export async function branchScope(dataDir, branch) {
  if (!branch) return undefined;
  try {
    const all = JSON.parse(await fs.readFile(scopesFile(), "utf8"));
    return all?.[branch];
  } catch (e) {
    if (e?.code !== "ENOENT") {
      slog("warn", "specs", `reading branch-scopes.json failed: ${e?.message || e} — coupling BOS-owned repos only`);
    }
    return undefined;
  }
}

/**
 * Where this branch's work lives, when that is somewhere OTHER than BOS's own
 * source — as a phrase for a log line, or `null` when BOS's source is the
 * answer.
 *
 * `repository` and `marketplace-item` branches both carry no BOS commits BY
 * CONSTRUCTION: their work is in the registered repository and in the user's
 * marketplace respectively. So "fully merged into base" is permanently TRUE for them and
 * says nothing whatever about whether the work is finished — anything that
 * reclaims merged branches has to skip them. `bos-core` and unscoped branches
 * do commit to BOS's source and are judged normally.
 *
 * ONE predicate instead of a `kind === "repository"` test at each call site.
 * `reconcileFeatureBranches` tested exactly that, so out of a single
 * branch-scopes.json holding both kinds, `bos/playable-core` (repository)
 * survived every boot and `bos/okf-summary-path-fix` (marketplace-item) was
 * deleted mid-session, along with its 1.2 GB data clone, during a routine
 * source update. A fourth scope kind has to come here and decide.
 */
export function externalWorkScope(scope) {
  if (scope?.kind === "repository") {
    return `the "${scope.repoId}" project, whose work lives in that repository`;
  }
  if (scope?.kind === "marketplace-item") {
    return `the "${scope.itemId ?? "(new)"}" marketplace item, whose work lives in the ${scope.marketplaceId} marketplace`;
  }
  return null;
}

/** Every coupled repo a promote/discard for `branch` must touch. `dst` is where
 *  each is (or will be) mounted as a worktree for this branch's preview.
 *
 *  SCOPED, because it was not. A change to one marketplace app created its
 *  branch in FIVE repositories — BOS's source, the user's marketplace, user-specs, the
 *  read-only bos-system-specs, and a user's entirely unrelated `police-mcp`.
 *  The old set ("every spec store, plus the user's marketplace") was correct when the only
 *  stores were BOS's own two; 050 made an arbitrary registered repository into a
 *  spec store and nothing here knew.
 *
 *    bos-core          BOS's source (the worktree itself) + user-specs
 *    marketplace-item  BOS's source + THE marketplace the scope names (071)
 *    repository        that repository only
 *
 *  A store that is not WRITABLE is excluded from every scope: `bos-system-specs`
 *  is read-only by documentation, and was being branched regardless.
 *
 *  UNSCOPED falls back to user-specs and nothing else (071 FR-024): with several
 *  marketplaces there is no "BOS's own" one to couple, and branching one nobody
 *  chose puts the user's work where nothing promotes it. */
export async function coupledReposFor(worktree, dataDir, branch) {
  const scope = await branchScope(dataDir, branch);
  const stores = (await listSpecStores()).filter((s) => s.writable !== false && s.owner !== "system");
  const mount = (s) => ({ ...s, dst: path.join(worktree, "specs", s.id) });
  const userSpecs = () => stores.filter((s) => s.id === "user-specs").map(mount);

  // SAY WHAT WAS DECIDED, every time. Without this, "which repositories did this
  // branch couple" is something you reconstruct from a branch list afterwards —
  // which is how the over-branching was found, and how a Supervisor still
  // running a PREVIOUS copy of this file went unnoticed for hours. A long-lived
  // process does not reload this module; a decision it prints does.
  const decided = (repos, why) => {
    if (branch) {
      slog("info", "specs", `branch "${branch}" [${why}] couples: ${repos.map((r) => r.id).join(", ") || "nothing"}`);
    }
    return repos;
  };

  if (scope?.kind === "repository") {
    const only = stores.filter((s) => s.id === scope.repoId);
    if (!only.length) {
      slog("warn", "specs", `branch "${branch}" is scoped to repository "${scope.repoId}", which is not a writable spec store`);
    }
    return decided(only.map(mount), `repository:${scope.repoId}`);
  }
  if (scope?.kind === "marketplace-item") {
    const mk = (await listWritableMarketplaces(CANONICAL_DATA)).find((m) => m.id === scope.marketplaceId && m.isRepo);
    if (!mk) {
      slog("warn", "specs", `branch "${branch}" is scoped to marketplace "${scope.marketplaceId}", which is not one of the user's marketplaces`);
      return decided([], `marketplace-item:${scope.marketplaceId}`);
    }
    return decided(
      [{ id: mk.id, root: mk.root, kind: "marketplace", dst: path.join(dataDir, WRITABLE_DIR, mk.id) }],
      `marketplace-item:${mk.id}`,
    );
  }
  if (scope?.kind === "bos-core") return decided(userSpecs(), "bos-core");

  if (branch) slog("warn", "specs", `branch "${branch}" has no recorded scope — coupling user-specs only`);
  return decided(userSpecs(), "unscoped");
}

/** Mount (or refresh) `repo`'s worktree for `branch` at `dst`. Reuses an
 *  intact existing mount; otherwise prunes stale registrations and adds the
 *  worktree — on the existing branch, or a new one off the repo's current
 *  primary branch.
 *
 *  `beginPreview` (preview.mjs) remounts every coupled repo on EVERY `/begin`
 *  call, with no per-branch lock around this step (unlike the worktree/clone
 *  provisioning above it, which IS de-duped via `previewProvisioning`) — and
 *  parallel agent tool calls can issue overlapping `/begin`s for the same
 *  branch. Two concurrent callers can both see `refExists` return false
 *  (branch doesn't exist yet) and both attempt `worktree add -b`; the loser
 *  fails with "a branch named … already exists", which `beginPreview`
 *  degrades to a `mountErrors` warning rather than surfacing loudly — so the
 *  preview silently keeps running with `specs/<store>` never mounted at all,
 *  which reads as a bafflingly "blank"/misconfigured preview since anything
 *  spec-dependent has nothing to read. Rather than chase down every possible
 *  concurrent caller, make the race self-healing here: if the `-b` create
 *  loses, the winner's branch now exists — just check that out instead of
 *  failing the mount. */
export async function mountCoupled(repo, dst, branch) {
  // A mount is a worktree DIRECTORY, never a link: `.git` and `rev-parse`
  // below both follow one, and a data clone's marketplace can be a link to the
  // canonical checkout (`cp -a` copies it). Taken for a mount when that
  // checkout sat on the preview's branch, it made the preview write into the
  // user's real repository. Only the link is removed, below — never its target.
  const isLink = await fs.lstat(dst).then((st) => st.isSymbolicLink(), (e) => {
    if (e?.code === "ENOENT") return false;
    throw e;
  });
  const mounted = !isLink && (await fs.access(path.join(dst, ".git")).then(() => true).catch(() => false));
  if (mounted) {
    let cur;
    try {
      cur = await git(["rev-parse", "--abbrev-ref", "HEAD"], dst);
    } catch (e) {
      slog("warn", "mount", `could not read current branch of existing mount ${dst}, remounting: ${e?.message || e}`, { branch });
      cur = null;
    }
    if (cur === branch) return;
  }
  await fs.rm(dst, { recursive: true, force: true }).catch((e) => slog("error", "mount", `cleanup of existing mount ${dst} failed: ${e?.message || e}`, { branch }));
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await git(["worktree", "prune"], repo.root).catch((e) => slog("warn", "mount", `worktree prune in ${repo.root} failed: ${e?.message || e}`, { branch })); // best-effort; the `worktree add` below still throws if it genuinely can't proceed
  if (await refExists(repo.root, `refs/heads/${branch}`)) {
    await git(["worktree", "add", dst, branch], repo.root);
    return;
  }
  const { base } = await coupledMergeTarget(repo);
  try {
    await git(["worktree", "add", "-b", branch, dst, base], repo.root);
  } catch (e) {
    if (!/already exists/i.test(e?.message || "")) throw e;
    await git(["worktree", "add", dst, branch], repo.root);
  }
}

/** Commit pending edits in the mounted worktree (mirrors the code-worktree
 *  commit in build.mjs). Most callers already commit as they go (Build
 *  Studio, installItem) — this is the safety net, not the primary path, so
 *  it must not throw "nothing to commit" as if it were a real failure. */
export async function commitCoupled(repo, dst, branch) {
  if (!(await fs.access(path.join(dst, ".git")).then(() => true).catch(() => false))) return;
  await git(["add", "-A"], dst);
  const dirty = await git(["status", "--porcelain"], dst);
  if (!dirty) return;
  await git([...GIT_IDENTITY, "commit", "-m", `${repo.kind} candidate (${branch})`], dst);
}

/**
 * Commit uncommitted edits in the repo's CANONICAL checkout, so a merge into
 * it can run at all.
 *
 * Unlike the BOS code checkout — where nothing legitimate lives and the safety
 * gate resets it (worktree.mjs `assertRepoIntegrity`) — a coupled repo's
 * canonical checkout is live content the running system writes into: installing
 * an item symlinks `data/system/<id>` → `data/user-marketplaces/<m>/items/<id>`, so every
 * agent edit and e2e run against an INSTALLED item lands here, uncommitted. So
 * this commits; it must never reset.
 *
 * Without it `git merge` refuses before starting — "Your local changes to the
 * following files would be overwritten by merge" — which is how the promote of
 * `bos/okf-auto-ingest-e2e` failed while reporting only a baffling
 * `git merge --abort` error (a refused merge leaves no MERGE_HEAD to abort).
 *
 * TRACKED edits only (`add -u`). What lands in these trees beside the edits is
 * build and report output — `.test-results/` in an item, and in one real spec
 * store an untracked `dist/` holding a `.wasm` and a `.glb`. `add -A` would
 * commit those and `pushCoupledBase` would push them to the user's own remote,
 * which is a worse outcome than the problem being solved. None of them is
 * content, and none of them has a `.gitignore` saying so yet. An untracked file
 * that genuinely blocks the merge now fails loudly and by name instead (the
 * merge's own error reaches the caller), which is the right place for a human
 * to decide whether it is junk.
 *
 * Returns `{ committed, untracked }` — what went into the commit (empty when
 * there was nothing tracked to commit) and what was deliberately left behind.
 */
export async function commitCoupledPrimary(repo, branch) {
  const dirty = await git(["status", "--porcelain"], repo.root);
  if (!dirty) return { committed: "", untracked: [] };
  const lines = dirty.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith("??")).map((l) => l.slice(2).trim());
  const tracked = lines.filter((l) => !l.startsWith("??"));
  if (!tracked.length) return { committed: "", untracked };
  await git(["add", "-u"], repo.root);
  await git([...GIT_IDENTITY, "commit", "-m", `${repo.kind}: commit live edits before merging ${branch}`], repo.root);
  return { committed: tracked.map((l) => l.trim()).join("; "), untracked };
}

/** Pre-check: can `branch` merge cleanly into `repo`'s current primary
 *  branch? Returns null when clean, else a description. Run BEFORE the code
 *  promote's point of no return so a coupled-repo conflict never strands a
 *  half-promoted feature. */
export async function coupledConflicts(repo, branch, baseOverride) {
  if (!(await refExists(repo.root, `refs/heads/${branch}`))) return null;
  // `baseOverride` is for a caller that already knows where it will merge and
  // must be pre-checked against THAT. A project merge targets the repository's
  // DEFAULT branch, not whatever its checkout happens to be on (053 FR-005c),
  // so pre-checking against `coupledMergeTarget` would clear a conflict the
  // real merge then hits.
  const base = baseOverride ?? (await coupledMergeTarget(repo)).base;
  let mb;
  try {
    mb = await git(["merge-base", base, branch], repo.root);
  } catch (e) {
    // This pre-check exists specifically to catch a conflict BEFORE promote's
    // point of no return — silently reading "can't compute merge-base" as
    // "no conflict" defeats that: a real problem here means promoteCoupled's
    // actual merge, later, fails unexpectedly with no pre-warning.
    slog("warn", "promote", `${repo.id}: merge-base(${base}, ${branch}) failed — cannot pre-check for conflicts: ${e?.message || e}`, { branch });
    return null;
  }
  try {
    await exec("git", ["merge-tree", "--write-tree", `--merge-base=${mb}`, base, branch], { cwd: repo.root, maxBuffer: 8 * 1024 * 1024 });
  } catch (e) {
    const out = `${String(e.stdout || "")}\n${String(e.stderr || "")}`.trim();
    return `${repo.id}: branch ${branch} conflicts with ${base}:\n${out || "(merge conflicts)"}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 035-spec-promote-conflict-escalation (FR-012a / FR-015) — the reported bug's
// site. A coupled-repo conflict used to dead-end: the pre-check threw
// `promote blocked — …` and the merge fell back to `merge --abort` + a
// warning, with no agent anywhere. Both now route through the SHARED
// reconciliation pipeline over the Supervisor's existing loopback HTTP
// (/api/gitfs/reconcile) — the Supervisor never imports BOS `@/` source and
// never hard-codes a BOS path; everything repo-specific is passed as the
// working context, which is the one thing that varies per repo (FR-003/004).

/** The working context for a coupled repo. This is the ONLY per-repo
 *  variation in the whole mechanism: the conflict agent reads and writes
 *  through the same `conflict_*` tools regardless of which repo it is. */
function workContextFor(repo, base, busy) {
  return {
    // A PROJECT is neither of BOS's own repos (053). Labelling one "user-specs"
    // hands the conflict agent a working context that says it is resolving a
    // spec store when it is resolving a user's own source tree — which is the
    // same misdirection that made a developer sub-agent write a game into the
    // VFS because its workspace note said "spec stores".
    repoKind: repo.kind === "project" ? "project" : repo.kind === "marketplace" ? "marketplace" : "user-specs",
    repoRoot: repo.root,
    repoLabel: repo.kind === "project" ? `the ${repo.id} project` : repo.kind === "marketplace" ? `the ${repo.id} marketplace` : `${repo.id} store`,
    // A busy (detached-HEAD) primary checkout means there is no tree to
    // merge in — resolutions are landed with commit-tree/update-ref.
    mode: busy ? "plumbing" : "working-tree",
  };
}

/**
 * Pre-check `branch` against `repo`, and when it conflicts, hand it to the
 * pipeline instead of throwing (FR-012a (1)).
 *
 * Returns `{ ok: true }` when there is nothing to do or the conflict was
 * resolved, or `{ ok: false, message, sessionId, conversationId }` when the
 * resolution genuinely did not complete — in which case the caller aborts the
 * promote, exactly as the old throw did, but now with a session to look at and
 * a rollback tag. `main`/base is never left conflicted either way (FR-017).
 */
/** Has `ref` actually been merged into `base`? A failed check is NOT "yes" —
 *  the caller destroys a branch on the strength of this answer. */
async function isAncestor(root, ref, base) {
  try {
    await git(["merge-base", "--is-ancestor", ref, base], root);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCoupledConflicts(repo, branch, onEscalate) {
  const conflict = await coupledConflicts(repo, branch);
  if (!conflict) return { ok: true };

  const { busy, base } = await coupledMergeTarget(repo);
  slog("warn", "promote", `${repo.id}: ${branch} conflicts with ${base} — escalating to the conflict-resolution agent`, { branch });

  let outcome;
  try {
    outcome = await reconcileImpl(
      {
        repoPath: repo.root,
        sourceRef: branch,
        strategy: "merge",
        ...workContextFor(repo, base, busy),
        operationLabel: "feature promote (coupled repo)",
        escalationContext: `Supervisor feature-promote pre-check: merging "${branch}" into "${base}" in the ${repo.id} repo conflicts.\n${conflict}`,
        completion: {
          kind: busy ? "plumbing-merge" : "merge",
          strategy: "merge",
          plumbingBaseBranch: base,
        },
      },
      onEscalate,
    );
  } catch (e) {
    // The pipeline itself was unreachable (BOS not up, job failed to start).
    // That is NOT a silent pass — the promote must still stop here, before
    // anything irreversible happens.
    return { ok: false, message: `${repo.id}: could not escalate the conflict: ${e?.message || e}\n${conflict}` };
  }

  if (outcome.status === "success" || outcome.status === "escalated") {
    // VERIFY, don't trust the status. "escalated" means the conflict was handed
    // to the resolution agent — not that anything landed — and the caller
    // responds to `ok: true` by force-DELETING this branch, which is the only
    // copy of the work. A real promote reported "merged … via conflict
    // resolution" one second after escalating, deleted the branch, and lost an
    // entire item redesign; it survived only as a dangling commit.
    //
    // The sibling code path (`requireReconciled`) has always verified an
    // escalation before accepting it. This is the same discipline, asked of git
    // rather than of a string: did `branch` actually become an ancestor of
    // `base`?
    const landed = await isAncestor(repo.root, branch, base);
    if (landed) {
      slog("info", "promote", `${repo.id}: conflict with ${base} resolved and verified merged (${outcome.status})`, { branch });
      return { ok: true, sessionId: outcome.sessionId, conversationId: outcome.devopsConversationId };
    }
    return {
      ok: false,
      sessionId: outcome.sessionId,
      conversationId: outcome.devopsConversationId,
      message:
        `${repo.id}: the conflict pipeline reported "${outcome.status}" but ${branch} is NOT merged into ${base}. ` +
        `The branch is intact and nothing was deleted — resolve it` +
        (outcome.devopsConversationId ? ` (conversation ${outcome.devopsConversationId})` : "") +
        ` and re-promote.`,
    };
  }
  return {
    ok: false,
    sessionId: outcome.sessionId,
    conversationId: outcome.devopsConversationId,
    message:
      `${repo.id}: the conflict between ${branch} and ${base} was not resolved ` +
      `(${outcome.sessionStatus || outcome.status}): ${outcome.error?.message || "no detail"}. ` +
      `Roll back with \`git reset --hard ${outcome.rollbackTag}\` in ${repo.root} if needed.`,
  };
}

/** Remove a repo's worktree registration for `dst` (dir may already be
 *  gone). Always recorded via `warnings` on failure — a leftover worktree
 *  registration is exactly the class of bug that left branches undeletable
 *  on a later attempt. */
async function removeCoupledWorktree(repo, dst, warnings) {
  await mutate(`${repo.id}: remove worktree ${dst}`, () => git(["worktree", "remove", "--force", dst], repo.root), warnings);
  await mutate(`${repo.id}: prune worktrees`, () => git(["worktree", "prune"], repo.root), warnings);
}

/**
 * Merge `branch` into `repo`'s current primary branch, then drop the
 * worktree + branch. Called right after the code promote succeeds (before
 * the preview's data clone/worktree removal, since a coupled worktree lives
 * inside it).
 *
 * If the primary checkout is busy (detached HEAD — no branch to merge into)
 * the merge is done via plumbing (merge-base + `merge-tree --write-tree` +
 * commit-tree + update-ref): the ref advances but the working directory is
 * never touched.
 *
 * A merge failure here is a REAL, user-visible partial-promote outcome — the
 * code already landed on base, but this repo's content didn't.
 *
 * Returns ONE of three distinguishable states, never collapsing two of them —
 * the weakness 053's design review named when it declined to reuse this
 * function ("it returns void and reports through a warnings[] array, so a
 * caller cannot tell 'merged' from 'there was nothing to merge'"), and the
 * reason the promote dialog could say "Promoted" over a repo that merged
 * nothing:
 *
 *   { merged: true,  target, push }            it is on `target`, verified
 *   { merged: false, nothingToMerge: true }    this branch never touched this repo
 *   { merged: false, target, reason }          it did NOT merge; the branch is intact
 *
 * `warnings` still receives the failure too — it is how every other partial
 * failure in a promote is reported — but no caller has to parse a string to
 * learn which of the three happened.
 */
// Push repo's `base` branch to every autoPush-enabled remote configured for
// it (git-remotes.json, scoped by repo.id — see push.mjs's runAutoPush).
// Called only after a successful merge; a push failure is recorded as a
// warning, never thrown — the merge itself already succeeded and must not be
// undone by a push problem.
async function pushCoupledBase(repo, base, warnings) {
  const results = await runAutoPush(repo.root, base, repo.id);
  for (const r of results) {
    if (r.status === "failed") warnings.push(`${repo.id}: auto-push to ${r.remoteName} failed: ${r.error}`);
  }
  return results;
}

/**
 * Fast-forward `repo`'s merge target to its autoPush remote before a promote
 * merges into it (see push.mjs's fastForwardFromAutoPushRemote for why). Runs
 * in promote's pre-flight, where nothing is irreversible yet.
 *
 * Never blocks a promote: a base that cannot be brought current still merges
 * locally, exactly as before — but the reason is a warning NOW, rather than an
 * auto-push rejection discovered after the code has already landed.
 */
export async function syncCoupledBase(repo, warnings) {
  const { busy, base } = await coupledMergeTarget(repo);
  const r = await fastForwardFromAutoPushRemote(repo.root, base, repo.id, { checkedOut: !busy });
  if (r.status === "fast-forwarded") {
    slog("info", "promote", `${repo.id}: fast-forwarded ${base} to ${r.remote}/${base} (${r.from.slice(0, 8)}..${r.to.slice(0, 8)}) before merging`);
  } else if (r.status === "diverged") {
    warnings.push(`${repo.id}: ${base} has diverged from ${r.remote}/${base} — the merge lands here, but cannot be pushed until the two are reconciled (Settings → Repositories → Pull).`);
  } else if (r.status === "failed") {
    warnings.push(`${repo.id}: could not bring ${base} up to date with ${r.remote ?? "its remote"} before merging: ${r.error}`);
  }
  return r;
}

/** Integrate base into the candidate, never the other way around, before review. */
export async function prepareCoupledForReview(repo, branch, onEscalate) {
  if (!(await refExists(repo.root, `refs/heads/${branch}`))) return undefined;
  const { base } = await coupledMergeTarget(repo);
  const baseCommit = await git(["rev-parse", `refs/heads/${base}`], repo.root);
  const oldHead = await git(["rev-parse", `refs/heads/${branch}`], repo.root);
  if (await isAncestor(repo.root, oldHead, baseCommit)) return { base, baseCommit, head: oldHead, hasChanges: false };
  if (!(await isAncestor(repo.root, baseCommit, oldHead))) {
    const outcome = await reconcileImpl({
      ...workContextFor({ ...repo, root: repo.dst }, branch, false),
      repoPath: repo.dst,
      sourceRef: baseCommit,
      strategy: "merge",
      featureBranchForDelegate: branch,
      operationLabel: "prepare coupled candidate for review",
    }, onEscalate);
    try {
      await requireReconciled({ branch }, outcome, repo.dst, `preparing ${repo.id} for spec reconciliation`);
    } catch (err) {
      err.sessionId = outcome.sessionId;
      err.devopsConversationId = outcome.devopsConversationId;
      throw err;
    }
    return await finishCoupledPreparation(repo, branch, base, baseCommit, oldHead, outcome.sessionId);
  }
  return finishCoupledPreparation(repo, branch, base, baseCommit, oldHead);
}

async function finishCoupledPreparation(repo, branch, base, baseCommit, oldHead, sessionId) {
  const head = await git(["rev-parse", `refs/heads/${branch}`], repo.root);
  if (!(await isAncestor(repo.root, baseCommit, head)) || !(await isAncestor(repo.root, oldHead, head))) {
    throw new Error(`promote blocked — ${repo.id} did not integrate ${base} into ${branch}; no candidate changes were promoted.`);
  }
  return { base, baseCommit, head, sessionId, hasChanges: true };
}

export async function assertPreparedCoupled(repo, branch, prepared) {
  if ((await coupledMergeTarget(repo)).base !== prepared.base ||
      await git(["rev-parse", `refs/heads/${prepared.base}`], repo.root) !== prepared.baseCommit ||
      await git(["rev-parse", `refs/heads/${branch}`], repo.root) !== prepared.head ||
      await git(["status", "--porcelain"], repo.dst)) {
    throw new Error(`${repo.id} changed after spec reconciliation; run Promote again.`);
  }
}

export async function promoteCoupled(repo, branch, dst, warnings, onEscalate, prepared) {
  if (prepared) {
    try {
      await assertPreparedCoupled(repo, branch, prepared);
      const { busy, base } = await coupledMergeTarget(repo);
      if (!prepared.hasChanges) {
        await removeCoupledWorktree(repo, dst, warnings);
        await deleteMergedBranch(repo, branch, base, warnings);
        return { id: repo.id, merged: false, nothingToMerge: true, reason: `"${branch}" brought no commits that ${base} lacks` };
      }
      if (busy) {
        await git(["update-ref", `refs/heads/${base}`, prepared.head, prepared.baseCommit], repo.root);
      } else {
        await git([...GIT_IDENTITY, "merge", "--ff-only", prepared.head], repo.root);
      }
      await removeCoupledWorktree(repo, dst, warnings);
      await deleteMergedBranch(repo, branch, base, warnings);
      const push = await pushCoupledBase(repo, base, warnings);
      return { id: repo.id, merged: true, target: base, push };
    } catch (err) {
      const reason = `${repo.id}: could not land the reviewed commit: ${err.message}`;
      warnings.push(reason);
      return { id: repo.id, merged: false, target: prepared.base, reason };
    }
  }
  if (!(await refExists(repo.root, `refs/heads/${branch}`))) {
    // Not a failure, and it must not read like one: most promotes couple repos
    // the branch never wrote to, and a caller that cannot tell this apart from
    // a failed merge either cries wolf every time or (what happened) reports
    // every outcome as success.
    return { id: repo.id, merged: false, nothingToMerge: true, reason: `no "${branch}" branch in ${repo.id}` };
  }
  await removeCoupledWorktree(repo, dst, warnings);
  const { busy, base } = await coupledMergeTarget(repo);
  // A branch whose tip `base` already contains brought nothing — the usual
  // shape for a source-only feature, which still couples user-specs and gets a
  // branch there that is never written to. That is the nothing-to-merge
  // outcome, not a merge: `git merge` answering "Already up to date" was logged
  // as "merged … onto master", and the push that followed shipped a stale base
  // and failed the promote over it (prod user-specs, 2026-10-16).
  if (await isAncestor(repo.root, branch, base)) {
    await deleteMergedBranch(repo, branch, base, warnings);
    slog("info", "promote", `${repo.id}: ${branch} has nothing ${base} lacks — nothing to merge, nothing pushed`, { branch });
    return { id: repo.id, merged: false, nothingToMerge: true, reason: `"${branch}" brought no commits that ${base} lacks` };
  }
  let untracked = [];
  try {
    if (!busy) {
      // A merge cannot run over a dirty tree (see commitCoupledPrimary). Only
      // on a real branch: on a detached HEAD the plumbing path below never
      // touches the working tree, and a commit made there would belong to no
      // branch — losing exactly what this is meant to preserve.
      const live = await mutate(`${repo.id}: commit live edits in ${repo.root}`, () => commitCoupledPrimary(repo, branch), warnings);
      untracked = live?.untracked ?? [];
      if (live?.committed) slog("info", "promote", `${repo.id}: committed live edits in the canonical checkout before merging: ${live.committed}`, { branch });
      if (untracked.length) slog("info", "promote", `${repo.id}: left ${untracked.length} untracked path(s) in the canonical checkout uncommitted: ${untracked.join(", ")}`, { branch });
      await git([...GIT_IDENTITY, "merge", "--no-edit", branch], repo.root);
      slog("info", "promote", `${repo.id}: merged ${branch} onto ${base}`, { branch });
    } else {
      const baseTip = await git(["rev-parse", base], repo.root);
      const branchTip = await git(["rev-parse", branch], repo.root);
      const mb = await git(["merge-base", base, branch], repo.root);
      const { stdout } = await exec("git", ["merge-tree", "--write-tree", `--merge-base=${mb}`, baseTip, branchTip], { cwd: repo.root, maxBuffer: 8 * 1024 * 1024 });
      const treeSha = stdout.trim().split("\n")[0];
      const mergeCommit = await git([...GIT_IDENTITY, "commit-tree", treeSha, "-p", baseTip, "-p", branchTip, "-m", `${repo.kind}: merge ${branch}`], repo.root);
      await git(["update-ref", `refs/heads/${base}`, mergeCommit], repo.root);
      slog("info", "promote", `${repo.id}: merged ${branch} into ${base} via plumbing (primary checkout busy)`, { branch });
    }
    await deleteMergedBranch(repo, branch, base, warnings);
    const push = await pushCoupledBase(repo, base, warnings);
    return { id: repo.id, merged: true, target: base, push, untracked };
  } catch (e) {
    // 035 (FR-012a (2)): this used to end here — `merge --abort` plus a
    // "merge manually in <root>" warning, and nothing else. It now routes
    // through the pipeline, which escalates to the conflict-resolution agent
    // with this repo's working context. Only if THAT doesn't land it does the
    // warning survive to the promote response.
    //
    // Abort only a merge that actually STARTED. `git merge` also fails
    // *before* starting — a dirty file it would overwrite, a held index.lock —
    // and leaves no MERGE_HEAD, so a blind `merge --abort` reports
    // "There is no merge to abort (MERGE_HEAD missing)". That warning was the
    // ONLY thing the okf-auto-ingest-e2e promote told its user; `e`, the real
    // reason, was dropped here and never reached the response at all.
    if (await refExists(repo.root, "MERGE_HEAD")) {
      await mutate(`${repo.id}: abort failed merge`, () => git(["merge", "--abort"], repo.root), warnings);
    }
    slog("warn", "promote", `${repo.id}: merge of ${branch} failed after code promote (${e?.message || e}) — escalating`, { branch });
    const resolved = await resolveCoupledConflicts(repo, branch, onEscalate).catch((err) => ({
      ok: false,
      message: `${repo.id}: escalation failed: ${err?.message || err}`,
    }));
    // VERIFY, exactly as resolveCoupledConflicts does after an escalation —
    // because its OTHER `ok: true` arrives here unverified: it answers that
    // when the pre-check finds no conflict, which is true and useless once the
    // merge has already failed for some other reason. The real promote took it
    // as "resolved", logged "merged … via conflict resolution" 132 ms after
    // escalating, and ran `git branch -D` on the only copy of the work.
    if (resolved.ok && (await isAncestor(repo.root, branch, base))) {
      slog("info", "promote", `${repo.id}: merged ${branch} onto ${base} via conflict resolution`, { branch });
      await deleteMergedBranch(repo, branch, base, warnings);
      const push = await pushCoupledBase(repo, base, warnings);
      return { id: repo.id, merged: true, target: base, via: "conflict-resolution", push, untracked };
    }
    const why = resolved.ok
      ? `the merge did not run and there was no conflict to resolve: ${e?.message || e} The branch is intact and nothing was deleted.`
      : resolved.message || e?.message || e;
    const msg = `${repo.id}: merge of ${branch} FAILED after code promote — ${why}`;
    slog("error", "promote", msg, { branch });
    // Still a warning as well as a result: `warnings` is what every other
    // partial-failure in this operation speaks through, and dropping it here
    // would make this the one failure a caller has to opt in to seeing.
    warnings.push(msg);
    return {
      id: repo.id,
      merged: false,
      target: base,
      reason: why,
      untracked,
      ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
      ...(resolved.conversationId ? { conversationId: resolved.conversationId } : {}),
    };
  }
}

/** Drop the coupled branch + worktree registration (Discard). Committed
 *  canonical history is untouched; uncommitted worktree edits die with the
 *  worktree, same as code. */
export async function discardCoupled(repo, branch, dst, warnings) {
  if (dst) await removeCoupledWorktree(repo, dst, warnings);
  else await mutate(`${repo.id}: prune worktrees`, () => git(["worktree", "prune"], repo.root), warnings);
  await deleteBranchForDiscard(repo, branch, warnings);
}

/** On startup: drop stale worktree registrations for every coupled repo
 *  (their worktrees lived inside code worktrees the Supervisor is about to
 *  remove) so a later mount/branch-delete can't fail on them. */
export async function pruneAllCoupledWorktrees() {
  // Startup hygiene, deliberately contained: a Supervisor that refuses to boot
  // over an unreadable specs root is a box nobody can repair from the UI. The
  // paths that DEPEND on the list (promote, preview mounting) let it throw.
  let stores = [];
  try {
    stores = await listSpecStores();
  } catch (e) {
    slog("error", "reconcile", `spec-store worktrees not pruned this boot — ${e?.message || e}`);
  }
  for (const s of stores) {
    await git(["worktree", "prune"], s.root).catch((e) => slog("warn", "reconcile", `worktree prune in spec store ${s.id} (${s.root}) failed: ${e?.message || e}`));
  }
  let marketplaces = [];
  try {
    marketplaces = (await listWritableMarketplaces(CANONICAL_DATA)).filter((m) => m.isRepo);
  } catch (e) {
    slog("error", "reconcile", `marketplace worktrees not pruned this boot — ${e?.message || e}`);
  }
  for (const m of marketplaces) {
    await git(["worktree", "prune"], m.root).catch((e) => slog("warn", "reconcile", `worktree prune in marketplace ${m.id} (${m.root}) failed: ${e?.message || e}`));
  }
}

/** Drop a branch's scope once the branch is gone (promote/discard).
 *
 *  `clearBranchScope` was written in branch-scope.ts for exactly this and wired
 *  to nothing, so every branch ever created kept an entry forever — and a REUSED
 *  branch name silently inherited the previous one's scope. The Supervisor is
 *  the process that deletes branches, so it is the one that has to do this. */
export async function clearCoupledBranchScope(branch, warnings) {
  if (!branch) return;
  let all;
  try {
    all = JSON.parse(await fs.readFile(scopesFile(), "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT") return;
    const msg = `could not read branch scopes to clear "${branch}": ${e?.message || e}`;
    slog("warn", "promote", msg, { branch });
    if (Array.isArray(warnings)) warnings.push(msg);
    return;
  }
  if (!all || !(branch in all)) return;
  delete all[branch];
  try {
    await fs.writeFile(scopesFile(), JSON.stringify(all, null, 2) + "\n", "utf8");
  } catch (e) {
    const msg = `could not clear the scope for "${branch}": ${e?.message || e}`;
    slog("warn", "promote", msg, { branch });
    if (Array.isArray(warnings)) warnings.push(msg);
  }
}
