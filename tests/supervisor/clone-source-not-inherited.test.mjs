// Reproduction: `npm run test:supervisor`, run INSIDE a live deployment,
// cloned the user's REAL data dir.
//
// Every Supervisor-managed process is launched with the deployment's
// coordinates in its environment, and on the bastion that now includes
// `BOS_CLONE_SOURCE=/bos/data` — the single-mount view of the canonical data
// dir (tools/supervisor/lib/worktree.mjs's cloneSource()). `makeSupervisorEnv`
// pins BOS_REPO / BOS_CANONICAL_DATA / BOS_WORKTREES / BOS_DATA_CLONES to its
// own temp dirs and its header promises that "nothing in this file ever
// touches … a real data/ directory" — but it never cleared BOS_CLONE_SOURCE,
// and `provisionClone` sources from THAT, not from CANONICAL_DATA.
//
// So a fixture clone copied /bos/data. Observed while running this suite on a
// live box: clone-hardlink-eperm's cross-device negative case filled a 1 GB
// /dev/shm with the user's `repositories/`, `.agent-backups/` and
// `vfs/` before failing with ENOSPC — a test reading production data and a
// disk-filling side effect, from a suite that believed itself hermetic. On the
// production box the same data dir is 8.6 GB.
//
// Sandboxing BOS_DATA_CLONES alone was never enough: a clone has two ends.
//
//   node --test tests/supervisor/clone-source-not-inherited.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeSupervisorEnv } from "./_data-helpers.mjs";

// Stands in for the live deployment's data dir, inherited through the
// environment the way a Supervisor-spawned process inherits it. Set BEFORE
// makeSupervisorEnv, because that is the position the real one arrives in.
const liveData = mkdtempSync(join(tmpdir(), "clone-source-inherited-live-"));
mkdirSync(join(liveData, "vfs", "Documents"), { recursive: true });
writeFileSync(join(liveData, "vfs", "Documents", "hello.txt"), "LIVE DEPLOYMENT DATA\n");
writeFileSync(join(liveData, "vfs", "Documents", "private.txt"), "the user's real files\n");
process.env.BOS_CLONE_SOURCE = liveData;

const env = makeSupervisorEnv("clone-source-inherited-");
const { provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { initLogStore, getLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);
await getLogStore()._ready;

mkdirSync(join(env.dataDir, "vfs", "Documents"), { recursive: true });
writeFileSync(join(env.dataDir, "vfs", "Documents", "hello.txt"), "fixture data\n");

test("an inherited BOS_CLONE_SOURCE is not what a fixture clone is sourced from", async () => {
  // The consequence is asserted before the mechanism, so a regression reports
  // what actually went wrong — "the suite copied the user's data" — rather
  // than "an env var was set".
  const target = join(env.clones, "inherited-source");
  await provisionClone(target);

  assert.equal(
    await readFile(join(target, "vfs", "Documents", "hello.txt"), "utf8"),
    "fixture data\n",
    "the clone must come from the fixture's data dir",
  );
  assert.ok(
    !existsSync(join(target, "vfs", "Documents", "private.txt")),
    "a file that exists only in the inherited live data dir must not appear in a fixture clone — if it does, this suite just copied the user's data",
  );
  assert.equal(
    process.env.BOS_CLONE_SOURCE,
    undefined,
    "makeSupervisorEnv must clear it: cloneSource() then falls back to the fixture's own CANONICAL_DATA, which is the whole point of pinning that",
  );
});

test.after(() => {
  rmSync(liveData, { recursive: true, force: true });
  env.cleanup();
});
