import { promises as fs } from "node:fs";
import { pathExists } from "./fsutil.mjs";
import path from "node:path";
import { createHash } from "node:crypto";
import { CANONICAL_DATA, REMOTE, REPO } from "./config.mjs";
import { git, mutate, meaningfulDirtyLines, GIT_IDENTITY, tagStamp, requireFeatureBranch, deleteMergedBranch } from "./gitutil.mjs";
import { coupledReposFor, commitCoupled, commitCoupledPrimary, prepareCoupledForReview, assertPreparedCoupled, promoteCoupled, clearCoupledBranchScope, syncCoupledBase } from "./coupled-repos.mjs";
import { buildAndStart } from "./build.mjs";
import { assertRepoIntegrity } from "./worktree.mjs";
import { redeployBase } from "./base.mjs";
import { stopProc } from "./proc.mjs";
import { reconcileViaApi, requireReconciled } from "./reconcile-client.mjs";
import { requireSpecReview } from "./spec-reconcile.mjs";
import { pushPromotedBase } from "./push.mjs";
import { clearActiveFeatureBranch } from "./conversations.mjs";
import { announceMovedItems } from "./item-update-client.mjs";
import { state, previews } from "./state.mjs";
import { log, slog } from "./log.mjs";

/** True when `base` is an ancestor of `candidateCommit` — i.e. fast-forwarding
 *  `base` onto it is still valid. Re-checked immediately before every
 *  `merge --ff-only` below: the candidate's own rebase/build/health-gate (as
 *  a preview) takes real wall-clock time, and nothing blocks the base branch
 *  from moving during that window (another promote, or an out-of-band
 *  rebase/reset of the base checkout) — so the precondition established
 *  earlier in `promote()` can go stale by the time this runs. Failing fast
 *  here with a clear message beats letting `merge --ff-only` fail deep
 *  inside a sequence that may already have stopped the base server. */
async function isFastForwardable(repoPath, base, candidateCommit) {
  try {
    await git(["merge-base", "--is-ancestor", base, candidateCommit], repoPath);
    return true;
  } catch (e) {
    // The caller throws a clear "advanced past the built candidate" error on
    // `false` — but that message can't distinguish a genuine non-ancestor
    // from `is-ancestor` itself failing (a corrupt ref, an unreadable repo).
    // This is the only place that distinction is still visible.
    slog("warn", "promote", `is-ancestor(${base}, ${candidateCommit}) in ${repoPath} failed: ${e?.message || e}`);
    return false;
  }
}

// ---- Fix C: preview service-config data-loss warning --------------------
// promote() is code-only: after merging the candidate's CODE (and coupled
// repos) into base, the preview's data clone (cand.dataDir) is destroyed.
// Any service runtime config a user set in preview — an item's data/secret.json
// (API key) or data/config.json (settings) — lives in that clone and is
// disposable by design (ADR-c: base is canonical, preview data is not carried
// over). That is correct, but it was SILENT: a user who configured an API key
// in preview and promoted found it gone on base with no warning.
//
// This is a WARNING, never a data-carry: it does not copy anything into base.
// It only surfaces, in the promote response, which per-item service configs
// set in preview will be lost so the user re-configures them on base.
const DATA_LOSS_FILES = ["secret.json", "config.json"];
const DATA_LOSS_FILE_LABEL = { "secret.json": "API key", "config.json": "settings" };

async function hashFile(p) {
  const buf = await fs.readFile(p);
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Scan a preview's data clone for per-item service runtime config and report
 * any file that is present in the preview but divergent from base's canonical
 * data dir (absent on base, or different content). Pure — takes both dirs as
 * arguments, touches nothing else, so it is testable in isolation.
 *
 * Returns one entry per divergent item:
 *   { item, files: ["secret.json", ...], message }
 * or [] when nothing set in preview differs from base (nothing to warn about).
 */
export async function scanDataLossWarnings(candDataDir, baseDataDir) {
  const candConfigRoot = path.join(candDataDir, "system", "config");
  let items = [];
  try {
    items = await fs.readdir(candConfigRoot, { withFileTypes: true });
  } catch (err) {
    // No config root in the preview: nothing could have been set there. One
    // that exists but cannot be read is an ERROR — answering "nothing to warn
    // about" would let the promote drop the very config this scan protects.
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const warnings = [];
  for (const item of items) {
    if (!item.isDirectory()) continue;
    const itemData = path.join(candConfigRoot, item.name, "data");
    const divergent = [];
    for (const file of DATA_LOSS_FILES) {
      const candFile = path.join(itemData, file);
      if (!(await pathExists(candFile))) continue; // not set in preview
      const baseFile = path.join(baseDataDir, "system", "config", item.name, "data", file);
      if (!(await pathExists(baseFile))) { divergent.push(file); continue; }
      if ((await hashFile(candFile)) !== (await hashFile(baseFile))) divergent.push(file);
    }
    if (divergent.length) {
      const label = divergent.map((f) => DATA_LOSS_FILE_LABEL[f] || f).join(" + ");
      warnings.push({
        item: item.name,
        files: divergent,
        message: `Service config (${label}) for ${item.name} set in preview will NOT be promoted — re-configure it on base after promote.`,
      });
    }
  }
  return warnings;
}

/**
 * Advance base to `candidateCommit`. Base has exactly ONE home in every
 * mode — the live checkout at REPO (042-worktree-collision) — the modes
 * differ only in how, or whether, the Supervisor restarts what runs there:
 *  - "reused": base is the user's OWN external `next dev` process. The merge
 *    lands in REPO (which is what that server reads); the Supervisor cannot
 *    restart someone else's process, so it just reports whether a manual
 *    restart is needed.
 *  - "dev": the Supervisor owns a `next dev` process in REPO — restart it.
 *  - "prod": the Supervisor owns a production server in REPO — REPO's
 *    checkout just moved forward, and dev's hot-reload doesn't apply to
 *    `next start`, so this rebuilds (`npm run build`) before restarting.
 *
 * The base branch ref moves (merge --ff-only) BEFORE any restart, same as
 * "dev"/"reused" always did. For "prod" this means a rebuild or health-check
 * failure leaves base down until it's fixed — deliberately: Promote is
 * gated on the candidate already having run as a live, human-verified
 * preview, so this is redeploying proven code, not a blind attempt. The
 * previous design avoided that downtime by adopting the candidate's OWN
 * preview worktree as base's identity instead of ever touching REPO — which
 * is exactly what let a later begin/build/discard for that same branch name
 * legitimately tear down the directory base was still running from. REPO is
 * never a path any preview lifecycle op computes or touches, so there is
 * nothing left to collide with.
 */
async function deployToBase(mode, candidateCommit, branch, warnings) {
  const tag = `bos/v${tagStamp()}`;
  const prevBaseCommit = state.base.commit;

  await git(["checkout", state.baseBranch], REPO);
  if (!(await isFastForwardable(REPO, state.baseBranch, candidateCommit))) {
    throw new Error(`promote failed: ${state.baseBranch} advanced past the built candidate for ${branch} (${candidateCommit}) while promoting; retry the promote so it reconciles against the current base.`);
  }
  await git(["merge", "--ff-only", candidateCommit], REPO);
  await git([...GIT_IDENTITY, "tag", "-a", tag, "-m", `promote ${branch}`], REPO);
  const pushResults = await pushPromotedBase(REPO, state.baseBranch);
  let deployed;
  try {
    deployed = await redeployBase({
      prevCommit: prevBaseCommit,
      newCommit: candidateCommit,
      warnings,
      what: `after merging ${branch} onto ${state.baseBranch}`,
      landed: "the merge already landed",
    });
  } catch (e) {
    throw new Error(`promote failed: ${e?.message || e}`, { cause: e });
  }
  if (mode === "reused") {
    log(`promoted ${branch} → base via live checkout (reused, tag ${tag})${deployed.needsRestart ? " — DEV SERVER RESTART REQUIRED (deps/config changed)" : ""}`);
  } else {
    log(`promoted ${branch} → base (tag ${tag}); base restarted${deployed.depsChanged ? " after npm install" : ""}`);
  }
  return { tag, pushResults, needsRestart: deployed.needsRestart, worktree: REPO, mode, ...(deployed.message ? { message: deployed.message } : {}) };
}

// Promote the preview to BASE. Everything up through the candidate's own
// rebase/build/health-gate (as a PREVIEW, on its own port) happens first,
// while base still serves — a failure there leaves the base branch
// untouched. Once that's proven, deployToBase merges it into base's own
// checkout (REPO) and, for a Supervisor-owned base, stops/rebuilds/restarts
// it there: base has exactly one home, so unlike the old worktree-swap
// design there is no "build elsewhere, cut over instantly" option — a
// rebuild or health-check failure on REPO leaves base down until it's
// fixed. See deployToBase's own doc comment for why that trade is
// deliberate. The caller (Settings → Versions / the top-bar Active ▾ menu)
// requires the user to already be actively previewing the candidate before
// this can be invoked at all, so it is never a blind attempt.
export async function promote(branch) {
  const cand = previews.get(requireFeatureBranch(branch, state.baseBranch));
  if (!cand) throw new Error(`no preview to promote for ${branch}`);
  if (cand.state === "stopped" || cand.state === "not-built") {
    const st = await buildAndStart(cand);
    if (st !== "ready") throw new Error(`preview ${cand.branch} is not ready (state: ${st}).`);
  }
  if (cand.state !== "ready") throw new Error(`preview ${cand.branch} is not ready (state: ${cand.state}).`);

  const warnings = [];
  // Per-coupled-repo outcome, structured. A dedicated field rather than a line
  // in `warnings[]` for the same reason `dataLossWarnings` is one: the UI has
  // to be able to tell "the code promoted but the marketplace did not" from "a
  // worktree cleanup printed something", and a string cannot say which.
  const coupledResults = [];
  // ONE gate for "the live base checkout must be clean" — the same one startup
  // and every build already go through. This used to be a second, divergent
  // implementation: it shared only `meaningfulDirtyLines` and then hard-FAILED
  // with a porcelain dump, while assertRepoIntegrity RESTORES and reports. So
  // promote refused over dirt that the build one step later would have cleaned
  // on its own — and an agent's leftover `okf-item-pw.config.ts`, written by a
  // `run_command` that did `cd /app` hours earlier, blocked a promote with an
  // error naming a file nobody remembered creating.
  //
  // Nothing legitimate lives in the base checkout; that is what worktrees are
  // for, and the restore behaviour elsewhere already encodes that. Clean it,
  // SAY what was cleaned (silently discarding would be the workaround), and
  // continue.
  const integrity = await assertRepoIntegrity("promote");
  if (integrity.touched && integrity.dirty) {
    warnings.push(
      `safety gate: the base checkout was dirty and has been restored before promoting. Cleaned: ${integrity.dirty}. ` +
        `Nothing in ${REPO} survives a promote — a feature's work belongs in its own worktree.`,
    );
  }
  // Post-condition, not trust: assertRepoIntegrity's restore is best-effort by
  // nature (it runs in an already-unexpected state), and promoting over a base
  // it failed to clean would merge into, or build from, something nobody
  // authored. Re-read and refuse if it did not work.
  const stillDirty = meaningfulDirtyLines(await git(["status", "--porcelain"], REPO));
  if (stillDirty.length > 0) {
    throw new Error(
      `base checkout (${REPO}) is still dirty after the safety gate tried to restore it — ` +
        `promote cannot continue. Resolve these by hand:\n${stillDirty.join("\n")}`,
    );
  }
  const dirty = await git(["status", "--porcelain"], REPO);
  // 035 (FR-018): whichever step escalated, the promote response carries the
  // resolution session id so the UI can link straight into the conflict pane.
  let conflictSessionId;
  // Fix C: per-item service-config data-loss warnings (structured) computed
  // just before the preview's data clone is destroyed. Surfaced in the response
  // AND folded into `warnings` via promoteIssues on the client.
  let dataLossWarnings = [];
  if (dirty) {
    // Only package-lock.json drift from a previous promote's npm install is
    // present — discard it so the upcoming fast-forward merge below isn't
    // blocked by a tracked-file conflict.
    await mutate("discard package-lock.json drift", () => git(["checkout", "--", "package-lock.json"], REPO), warnings);
  }

  // 020: coupled-repo work (specs + the branch's marketplace) promotes WITH the code.
  // Commit any pending worktree edits, then pre-check every merge — a
  // conflict in ANY coupled repo must fail the promote before anything
  // irreversible happens.
  const repos = await coupledReposFor(cand.worktree, cand.dataDir, cand.branch);
  // Keep conflict resolutions on the candidate until its spec review clears.
  const onCoupledEscalate = (devopsConversationId, sessionId) => {
    cand.state = "escalated";
    cand.devopsConversationId = devopsConversationId;
    cand.conflictSessionId = sessionId;
  };
  const coupledHeads = new Map();
  const preparedCoupled = new Map();
  for (const repo of repos) {
    try {
      await commitCoupled(repo, repo.dst, cand.branch);
    } catch (e) {
      // MUST abort, not warn-and-continue: promoteCoupled (later, after the
      // code promote's point of no return) tears down this exact worktree
      // with `git worktree remove --force`, which silently discards
      // whatever isn't committed. A failed commit here left something
      // uncommitted — proceeding would promote a stale version of this repo
      // and then destroy the real one. Nothing irreversible has happened
      // yet at this point, so failing here is still safe.
      throw new Error(`promote blocked — could not commit pending ${repo.id} changes in ${repo.dst}: ${e?.message || e}. Nothing was promoted; fix the issue and retry.`);
    }
    try {
      // And the CANONICAL checkout, which is live content too: an installed
      // item is a symlink into it, so agent and e2e edits land there
      // uncommitted. The pre-check below reads the object store (merge-tree)
      // and cannot see them — so without this it clears a merge that then
      // cannot run, or conflicts, on the far side of the point of no return.
      // Same reason to fail here rather than warn: nothing is irreversible yet,
      // and a merge into a tree that refused to commit cannot work later.
      const live = await commitCoupledPrimary(repo, cand.branch);
      if (live.committed) {
        warnings.push(`${repo.id}: committed uncommitted live edits in ${repo.root} before merging: ${live.committed}`);
        slog("warn", "promote", `${repo.id}: committed live edits in the canonical checkout before promoting: ${live.committed}`, { branch: cand.branch });
      }
    } catch (e) {
      throw new Error(`promote blocked — could not commit live edits in the ${repo.id} checkout (${repo.root}): ${e?.message || e}. Nothing was promoted; fix the issue and retry.`);
    }
    // Where the canonical checkout is before this promote moves it (the sync
    // below, the merge after the code promote): base runs the items it hosts
    // from here, and is told what moved once the coupled repos have landed.
    coupledHeads.set(repo.id, await git(["rev-parse", "HEAD"], repo.root));
    // Merge onto what the remote has, not what this checkout last saw — the
    // coupled counterpart of syncing base with origin below. Before the
    // pre-check, so the conflict check runs against the base that will merge.
    await syncCoupledBase(repo, warnings);
    const prepared = await prepareCoupledForReview(repo, cand.branch, onCoupledEscalate);
    if (prepared) {
      preparedCoupled.set(repo, prepared);
      if (prepared.sessionId) conflictSessionId = prepared.sessionId;
    }
    if (cand.state === "escalated") {
      // Resolved: clear the interim indicator so the promote continues in a
      // clean state (mirrors requireReconciled's own contract).
      cand.state = "ready";
      cand.devopsConversationId = undefined;
    }
  }

  // 1) Sync base with origin FIRST (001-external-repo-integration, US6): the
  // same shared reconciliation pipeline used for every GitFS instance (tag,
  // sync, strategy, scripted rebase fallback, DevOps Agent escalation) —
  // reduces the odds that the later push is rejected because base silently
  // drifted from origin between promotes (e.g. another environment pushed
  // independently).
  slog("info", "promote", `syncing base (${state.baseBranch}) with ${REMOTE} before merging ${cand.branch}`, { branch: state.baseBranch, versionLabel: "base" });
  const baseSync = await reconcileViaApi(
    {
      repoPath: REPO,
      remote: REMOTE,
      branch: state.baseBranch,
      sourceRef: `${REMOTE}/${state.baseBranch}`,
      strategy: "merge-squash",
      escalationContext: `Supervisor promote: syncing base branch "${state.baseBranch}" with "${REMOTE}" before merging feature branch "${cand.branch}" onto it.`,
    },
    (devopsConversationId, sessionId) => {
      cand.state = "escalated";
      cand.devopsConversationId = devopsConversationId;
      cand.conflictSessionId = sessionId;
      conflictSessionId = sessionId;
    },
  );
  if (baseSync.sessionId) conflictSessionId = baseSync.sessionId;
  await requireReconciled(cand, baseSync, REPO, `syncing base (${state.baseBranch}) with ${REMOTE}`);
  if (baseSync.warnings?.length) warnings.push(...baseSync.warnings);
  slog("info", "promote", `base (${state.baseBranch}) synced with ${REMOTE}${baseSync.method ? ` via ${baseSync.method}` : " (already up to date)"}`, { branch: state.baseBranch, versionLabel: "base" });

  // 2) Make the preview a clean descendant of the now-synced base, in its
  // own worktree. FF: already ahead → nothing to do. Otherwise: squash-merge
  // the candidate's changes onto base via the same shared pipeline.
  let candIsDescendant = true;
  try {
    await git(["merge-base", "--is-ancestor", state.baseBranch, "HEAD"], cand.worktree);
  } catch (e) {
    // Treated as "not a descendant" (triggers the rebase path below) — the
    // safe default when this can't be confirmed either way; still worth
    // knowing it was the check itself failing, not a genuine divergence.
    slog("warn", "promote", `is-ancestor(${state.baseBranch}, HEAD) in ${cand.worktree} failed: ${e?.message || e}`, { branch: cand.branch });
    candIsDescendant = false;
  }
  if (!candIsDescendant) {
    cand.state = "building";
    await stopProc(cand);
    const originalCandTip = await git(["rev-parse", "HEAD"], cand.worktree);
    await git(["reset", "--hard", state.baseBranch], cand.worktree);
    slog("info", "promote", `merging ${cand.branch} (${originalCandTip}) onto ${state.baseBranch}`, { branch: cand.branch, versionLabel: "base" });
    const merge = await reconcileViaApi(
      {
        repoPath: cand.worktree,
        sourceRef: originalCandTip,
        strategy: "merge-squash",
        featureBranchForDelegate: cand.branch,
        escalationContext: `Supervisor promote: merging feature branch "${cand.branch}" (original tip ${originalCandTip}) onto base "${state.baseBranch}".`,
      },
      (devopsConversationId, sessionId) => {
        cand.state = "escalated";
        cand.devopsConversationId = devopsConversationId;
        cand.conflictSessionId = sessionId;
        conflictSessionId = sessionId;
      },
    );
    if (merge.sessionId) conflictSessionId = merge.sessionId;
    await requireReconciled(cand, merge, cand.worktree, `merging ${cand.branch} onto ${state.baseBranch}`);
    if (merge.warnings?.length) warnings.push(...merge.warnings);
    slog("info", "promote", `${cand.branch} merged onto ${state.baseBranch}${merge.method ? ` via ${merge.method}` : ""}`, { branch: cand.branch, versionLabel: "base" });

    cand.state = "building";
    const st = await buildAndStart(cand);
    if (st !== "ready") throw new Error(`rebuilt preview ${cand.branch} failed its health check (state: ${st}); base unchanged.`);
  }
  const newCommit = await git(["rev-parse", "HEAD"], cand.worktree);
  const baseCommit = await git(["rev-parse", `refs/heads/${state.baseBranch}`], REPO);
  const review = await requireSpecReview(cand.branch);
  const expected = [{ id: "bos", head: newCommit, baseCommit }, ...Array.from(preparedCoupled, ([repo, prepared]) => ({ id: repo.id, head: prepared.head, baseCommit: prepared.baseCommit }))];
  for (const { id, head, baseCommit } of expected) {
    if (!Array.isArray(review.repos) || !review.repos.some((r) => r?.id === id && r.head === head && r.baseCommit === baseCommit)) {
      throw new Error(`promote blocked — spec reconciliation did not cover the prepared ${id} commits; retry Promote.`);
    }
  }
  if (await git(["rev-parse", `refs/heads/${state.baseBranch}`], REPO) !== baseCommit ||
      await git(["rev-parse", "HEAD"], cand.worktree) !== newCommit ||
      cand.commit !== newCommit || await git(["status", "--porcelain"], cand.worktree)) {
    throw new Error("promote blocked — the built source changed during spec reconciliation; rebuild and retry.");
  }
  for (const [repo, prepared] of preparedCoupled) await assertPreparedCoupled(repo, cand.branch, prepared);

  const mode = state.base?.dev ? "dev" : state.base?.reused ? "reused" : "prod";
  const deploy = await deployToBase(mode, newCommit, cand.branch, warnings);

  // Deregister the preview NOW, the instant base has actually adopted the
  // new code — not after the teardown steps below, which is where it used
  // to live. Those steps (stopProc, promoteCoupled, worktree/data-clone
  // removal) can take a real, non-trivial amount of time, and cand.worktree
  // stops existing on disk partway through them (the `git worktree remove`
  // mutate() call below). A concurrent /__supervisor/state poll that still
  // found this preview in the map during that window (liveBranch() reading
  // cand.worktree) would hit exactly that gone-directory race — a harmless
  // but alarming "not a git repository"/"spawn git ENOENT" warning. Once
  // deployToBase has succeeded there is no path back to using this preview
  // again regardless of how the best-effort cleanup below goes, so nothing
  // after this point needs it to still be registered.
  previews.delete(cand.branch);

  // Land the coupled repos now that the code promote is committed, BEFORE
  // the preview's worktree/data clone (which is what each coupled worktree
  // physically lives inside) is torn down below. Any merge failure here is
  // recorded into `warnings`, not silently dropped — the whole point of
  // this refactor.
  await stopProc(cand); // the preview's pool-port server is now redundant — reap it so it doesn't leak
  for (const repo of repos) {
    const prepared = preparedCoupled.get(repo);
    coupledResults.push(prepared
      ? await promoteCoupled(repo, cand.branch, repo.dst, warnings, onCoupledEscalate, prepared)
      : { id: repo.id, merged: false, nothingToMerge: true, reason: "no candidate changes to land" });
    if (cand.conflictSessionId) conflictSessionId = cand.conflictSessionId;
  }
  // Base (re)started in deployToBase — or, reused, never restarted — BEFORE
  // the coupled repos moved, so the items it installed from them still run
  // the old code. Tell it which moved (item-update-client.mjs).
  await announceMovedItems(repos, coupledHeads, warnings, { branch: cand.branch });

  if (coupledResults.some((result) => !result.merged && !result.nothingToMerge)) {
    cand.state = "stopped";
    previews.set(cand.branch, cand);
    warnings.push("Code landed, but at least one reviewed coupled commit did not. The candidate and its data clone were kept for recovery.");
    return promoteResult();
  }

  // Base never adopts the candidate's worktree — it always runs from REPO
  // (see deployToBase) — so the preview's worktree, data clone, and branch
  // are always fully disposable once promoted, in every mode.
  await mutate(`remove preview worktree ${cand.worktree}`, () => git(["worktree", "remove", "--force", cand.worktree]), warnings);
  // Fix C: the data clone is destroyed next. Warn about any per-item service
  // config (API key / settings) set in preview that will not survive. A scan
  // failure must NOT block the promote, but it must be loud — silently
  // swallowing it would reintroduce the exact data-loss blindness being fixed.
  dataLossWarnings = await scanDataLossWarnings(cand.dataDir, CANONICAL_DATA).catch((e) => {
    const msg = `data-loss warning scan failed: ${e?.message || e}`;
    slog("warn", "promote", msg, { branch: cand.branch });
    warnings.push(msg);
    return [];
  });
  await mutate(`remove data clone ${cand.dataDir}`, () => fs.rm(cand.dataDir, { recursive: true, force: true }), warnings);
  // The code half: `deployToBase` has already merged and committed it, so this
  // asks git the same question every other delete site now asks.
  await deleteMergedBranch({ id: "", root: REPO }, cand.branch, state.baseBranch, warnings);
  // Any conversation still pointing at this now-deleted branch must be reset
  // to base — otherwise the next thing that resolves its active branch
  // (a dev-harness call, an app install, …) recreates one of the same name,
  // which looks like "the branch came back" and, before REPO became base's
  // only home, could land the new preview on a path base itself still used.
  await clearActiveFeatureBranch(cand.branch, warnings);
  // The scope outlived the branch: nothing cleared it, so every branch ever
  // created kept an entry and a REUSED name silently inherited the old scope.
  await clearCoupledBranchScope(cand.branch, warnings);

  return promoteResult();

  function promoteResult() {
    return { tag: deploy.tag, branch: cand.branch, pushResults: deploy.pushResults, needsRestart: deploy.needsRestart, message: deploy.message, dev: deploy.mode === "dev", reused: deploy.mode === "reused", warnings, ...(coupledResults.length ? { coupled: coupledResults } : {}), ...(dataLossWarnings.length ? { dataLossWarnings } : {}), ...(conflictSessionId ? { sessionId: conflictSessionId } : {}) };
  }
}
