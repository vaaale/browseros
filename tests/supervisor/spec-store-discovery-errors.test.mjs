// The Supervisor's spec-store discovery must tell "no stores" from "could not look".
//
// listSpecStores() (coupled-repos.mjs) is the Supervisor's own implementation
// of the contract src/lib/specs/stores.ts listStores() implements for BOS — it
// cannot import src/. Both answered an unreadable specs root as "no stores";
// this one at least logged it:
//
//   if (e?.code !== "ENOENT") slog("warn", "specs", `reading SPECS_ROOT … failed`);
//   return [];
//
// Logging is not enough here (AGENTS.md §1.2): coupledReposFor builds a
// promote's coupled repos from this list, so an unreadable root meant a
// promote that coupled NO spec store — the feature's spec work silently not
// merged. And `catch { continue }` per entry did the same for one store BOS
// could not reach.
//
// The expected absences stay absences (no specs root yet, a dangling link, a
// directory with no manifest). The two startup-hygiene passes keep the
// Supervisor booting — they log the failure and reconcile nothing — because a
// Supervisor that will not start is a box nobody can repair from the UI.
//   node --test tests/supervisor/spec-store-discovery-errors.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, makeSpecStore } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("spec-discovery-errors-");
const SPECS = join(env.dataDir, "specs");
process.env.BOS_SPECS_ROOT = SPECS;

const { listSpecStores, pruneAllCoupledWorktrees } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { reconcileWorkspaces } = await import("../../tools/supervisor/lib/workspace.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

const asRoot = process.getuid?.() === 0;

test("no specs root yet is no stores", async () => {
  rmSync(SPECS, { recursive: true, force: true });
  assert.deepEqual(await listSpecStores(), []);
});

test("an unreadable specs root is an error, not 'no stores'", { skip: asRoot && "root ignores permission bits" }, async () => {
  mkdirSync(SPECS, { recursive: true });
  makeSpecStore(SPECS, "user-specs");
  chmodSync(SPECS, 0o000);
  try {
    await assert.rejects(listSpecStores(), /EACCES/);
  } finally {
    chmodSync(SPECS, 0o755);
    rmSync(SPECS, { recursive: true, force: true });
  }
});

test("a store BOS cannot reach is an error, not a store that is not there", { skip: asRoot && "root ignores permission bits" }, async () => {
  mkdirSync(SPECS, { recursive: true });
  const locked = makeSpecStore(SPECS, "user-specs");
  chmodSync(locked, 0o600);
  try {
    await assert.rejects(listSpecStores(), /EACCES/);
  } finally {
    chmodSync(locked, 0o755);
    rmSync(SPECS, { recursive: true, force: true });
  }
});

test("a dangling link and a directory with no manifest are skipped, as before", async () => {
  mkdirSync(SPECS, { recursive: true });
  makeSpecStore(SPECS, "user-specs");
  symlinkSync(join(SPECS, "..", "no-such-store"), join(SPECS, "dangling"));
  mkdirSync(join(SPECS, "not-a-store"));
  try {
    assert.deepEqual((await listSpecStores()).map((s) => s.id), ["user-specs"]);
  } finally {
    rmSync(SPECS, { recursive: true, force: true });
  }
});

test("startup hygiene survives an unreadable specs root, and touches no workspace", { skip: asRoot && "root ignores permission bits" }, async () => {
  mkdirSync(SPECS, { recursive: true });
  makeSpecStore(SPECS, "user-specs");
  const workspace = join(env.worktrees, "projects", "user-specs", "some-work");
  mkdirSync(workspace, { recursive: true });
  chmodSync(SPECS, 0o000);
  try {
    await pruneAllCoupledWorktrees();
    await reconcileWorkspaces();
    assert.ok(existsSync(workspace), "a workspace must never be reclaimed on the strength of a listing that failed");
  } finally {
    chmodSync(SPECS, 0o755);
    rmSync(SPECS, { recursive: true, force: true });
    rmSync(join(env.worktrees, "projects"), { recursive: true, force: true });
  }
});

test.after(() => env.cleanup?.());
