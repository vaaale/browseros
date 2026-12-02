#!/usr/bin/env node
// BrowserOS Supervisor — the stable control plane for live version control
// (specs/005-self-modification/spec.md, run-model A).
//
// It owns the PUBLIC port and reverse-proxies to internal `next start` instances:
//  - BASE: the current promoted code, ALWAYS running on BASE_PORT.
//  - PREVIEW: at most one feature branch being viewed, on a port drawn from a pool
//    above BASE_PORT. Previews live in branch-named worktrees so the bookkeeping
//    survives restarts and a branch can be resumed after a Stop.
// It serves the version-independent /__supervisor control surface so the running
// OS can be swapped safely.
//
// Standalone & dependency-light (Node built-ins only): the Supervisor is the
// trusted kernel and is NOT itself self-modified. Run: `npm run supervisor`.
//
// This file is intentionally thin — it only boots the process and wires the
// HTTP server. Everything else lives under lib/, organized by dependency
// layer (see each file's own header comment):
//   state.mjs, config.mjs, gitutil.mjs, log.mjs   — leaves, no internal deps
//   proc.mjs, worktree.mjs, coupled-repos.mjs      — process/git/repo primitives
//   base.mjs, preview.mjs, build.mjs               — version lifecycles
//   reconcile-client.mjs, push.mjs, promote.mjs    — orchestration
//   control.mjs                                    — the HTTP control surface

import { promises as fs } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { PUBLIC_PORT, BASE_PORT, POOL_SIZE, CANONICAL_DATA, BASE_DEV, REUSE_BASE_PORT, BEHIND_BASTION, BASTION_PROOF } from "./lib/config.mjs";
import { git } from "./lib/gitutil.mjs";
import { initLogStore, getLogStore, startPruneInterval, log, slog } from "./lib/log.mjs";
import { probeOnce, reapOrphanedPreviewServers, stopProc } from "./lib/proc.mjs";
import { reconcileWorktrees, reconcileWorktreeDirs, reconcileFeatureBranches, reconcileDataClones, assertRepoIntegrity } from "./lib/worktree.mjs";
import { pruneAllCoupledWorktrees } from "./lib/coupled-repos.mjs";
import { reconcileWorkspaces } from "./lib/workspace.mjs";
import { buildAndStartBase, buildAndStartBaseDev } from "./lib/base.mjs";
import { restorePreviews } from "./lib/preview.mjs";
import { runDataMigrations } from "./lib/data-migrations.mjs";
import { state, previews } from "./lib/state.mjs";
import { createPublicServer } from "./lib/public-server.mjs";
import { createFrontDoor, isLoopbackAddress } from "./lib/front-door.mjs";

initLogStore(CANONICAL_DATA);

async function main() {
  if (!state.baseBranch) state.baseBranch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  // Data migrations FIRST: every step below reads data they move (071 moved
  // the one local marketplace into `data/user-marketplaces/`). A failure stops the
  // Supervisor, naming the step — running on a half-migrated layout would
  // treat the user's own apps as third-party.
  await runDataMigrations();
  // Order matters, and each step depends on the one before it.
  //
  //   worktrees      registration-driven; safety-COMMITS a dirty worktree
  //                  before removing it, so work in flight becomes a commit
  //   branches       merged-only, so the commit just made protects its branch
  //   worktree dirs  what git has disowned; a branch reclaimed above makes its
  //                  leftover directory reclaimable in this same boot
  //   clones         same, for the data clone
  //   workspaces     the same two jobs for PROJECT worktrees, which live in
  //                  their own repositories and so are invisible to every pass
  //                  above: `git worktree list` in BOS's repo never reports
  //                  them, and the two directory sweeps scan `<root>/bos` only
  //
  // Running the two directory-driven sweeps AFTER the branch pass is what lets
  // one boot finish the job instead of leaving debris for the next one.
  await reconcileWorktrees();
  await reconcileFeatureBranches();
  await reconcileWorktreeDirs();
  await reconcileDataClones();
  await pruneAllCoupledWorktrees();
  // Safety-commits a dirty project workspace before reclaiming anything, for
  // the same reason reconcileWorktrees does it for BrowserOS's: a delegation
  // interrupted by a restart must not lose what it had not yet committed.
  await reconcileWorkspaces();
  await reapOrphanedPreviewServers();
  // Post-start safety gate: assert (and restore) the live checkout before accepting traffic.
  await assertRepoIntegrity("startup");

  // Logging retention (best-effort from the `logging` config namespace) + periodic prune.
  try {
    const cfg = JSON.parse(await fs.readFile(path.join(CANONICAL_DATA, "config", "logging.json"), "utf8"));
    const logStore = getLogStore();
    if (Number(cfg.retentionDays) > 0) logStore.retentionDays = Number(cfg.retentionDays);
    if (Number(cfg.maxSizeMb) > 0) logStore.maxBytes = Number(cfg.maxSizeMb) * 1024 * 1024;
  } catch (e) {
    // ENOENT (no logging.json written yet) is expected — LogStore's own
    // defaults apply silently. Malformed JSON doing the same is a real
    // misconfiguration worth surfacing.
    if (e?.code !== "ENOENT") slog("warn", "boot", `reading logging.json failed, using LogStore defaults: ${e?.message || e}`);
  }
  startPruneInterval();

  await restorePreviews();
  // The base checks the restored preview registry during instrumentation,
  // before it can serve health. Open those two local reads first, but don't
  // route app traffic or allow control mutations while startup is in flight.
  let startupFinished = false;
  const admit = createFrontDoor({ behindBastion: BEHIND_BASTION, proof: BASTION_PROOF });
  const server = createPublicServer((req) => {
    const refusal = admit(req);
    if (refusal || startupFinished) return refusal;
    const { pathname } = new URL(req.url, "http://localhost");
    if (req.method === "GET" && !req.headers.upgrade && isLoopbackAddress(req.socket.remoteAddress) &&
        (pathname === "/__supervisor/state" || pathname === "/__supervisor/branches")) return null;
    return { status: 503, error: "BrowserOS is starting." };
  });
  server.listen(PUBLIC_PORT);
  await once(server, "listening");

  if (BASE_DEV) {
    await buildAndStartBaseDev();
  } else if (REUSE_BASE_PORT) {
    let commit;
    try { commit = await git(["rev-parse", "HEAD"]); } catch (e) {
      slog("warn", "boot", `reading current commit failed: ${e?.message || e}`);
      commit = undefined;
    }
    state.base = { role: "base", port: REUSE_BASE_PORT, state: "ready", reused: true, branch: state.baseBranch, commit };
    log(`reusing existing server on :${REUSE_BASE_PORT} as base (dev mode)`);
    if (!(await probeOnce(REUSE_BASE_PORT))) {
      log(`WARNING: nothing is responding on :${REUSE_BASE_PORT}. Reuse mode proxies base there — start \`npm run dev\` on :${REUSE_BASE_PORT} first, or set BOS_BASE_DEV=1 so the Supervisor owns + serves base itself.`);
    }
  } else {
    await buildAndStartBase(await git(["rev-parse", "HEAD"]));
  }

  startupFinished = true;
  log(`listening on :${PUBLIC_PORT} (base branch: ${state.baseBranch}, base port: ${BASE_PORT}, preview pool: ${BASE_PORT + 1}-${BASE_PORT + POOL_SIZE}); control at /__supervisor`);
}

// Kill the Supervisor's OWNED servers (base + all previews) when it exits.
// Those children are spawned `detached` (own process group) so stopProc can
// kill the whole group — but detached also means they would OUTLIVE the
// Supervisor on Ctrl+C. Reap them here. A reused (external) base has no
// owned proc and is left alone (it's the user's own process).
async function shutdown(signal) {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  log(`received ${signal} — stopping owned servers (base + previews)`);
  try {
    await Promise.all([stopProc(state.base), ...[...previews.values()].map((p) => stopProc(p))]);
  } catch (e) {
    log(`shutdown: best-effort stop of owned servers hit an error (exiting anyway): ${e?.message || e}`);
  }
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => void shutdown(sig));

main().catch((e) => { console.error("[supervisor] fatal:", e); process.exit(1); });
