// Nothing a unit test makes in the checkout may outlive it (tests/_test-scratch.ts;
// the global setup and teardown in playwright.unit.config.ts).
//
//   npm run test:unit -- tests/test-scratch.test.ts
//
// Found 2026-10-29: 9,121 leftovers (1.4 GB) under tests/services/.tmp — a
// sibling `<dir>-clone` each of five branch-data-root tests made beside its
// managed data dir and never removed, 974 runs' worth, and others. They held
// symlinks that dangle once what they pointed into was removed, and
// `next build` walks the whole project root: a dangling link under it is a
// FATAL Turbopack panic (docs/dev/design-heuristics.md, "Turbopack walks the
// whole project root"). Nothing failed when a test leaked, so nobody knew.

import { test, expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearScratch, leftovers } from "./_test-scratch";
import { checkRun } from "./_unit-global-teardown";

let root: string;
test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "test-scratch-"));
});
test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("whatever is left in a .tmp* dir anywhere under tests/ is a leftover — an empty one is not", () => {
  mkdirSync(join(root, "services", ".tmp", "branch-data-root-4242-7-clone"), { recursive: true });
  symlinkSync("../gone", join(root, "services", ".tmp", "dangling-4242-8"));
  mkdirSync(join(root, "agent", ".tmp-headless"), { recursive: true });
  mkdirSync(join(root, "agent", "not-scratch", "x"), { recursive: true });
  expect(leftovers(root).sort()).toEqual([join("services", ".tmp", "branch-data-root-4242-7-clone"), join("services", ".tmp", "dangling-4242-8")]);
});

test("clearing the scratch removes it, a read-only directory a test made to provoke EACCES included", () => {
  const ro = join(root, "scheduler", ".tmp", "engine-failures-1-1", "locked");
  mkdirSync(ro, { recursive: true });
  writeFileSync(join(ro, "f"), "x");
  chmodSync(ro, 0o555);
  clearScratch(root);
  expect(existsSync(join(root, "scheduler", ".tmp"))).toBe(false);
  expect(leftovers(root)).toEqual([]);
});

test("the run fails on leftovers, naming each leaking fixture once however many runs of it leaked", async () => {
  for (const n of ["branch-data-root-11-1-clone", "branch-data-root-11-2-clone", "files-crud-12-3"]) mkdirSync(join(root, "services", ".tmp", n), { recursive: true });
  await expect(checkRun({ scratchRoot: root })).rejects.toThrow(/left 3 entries[\s\S]*branch-data-root-clone\s+×2[\s\S]*files-crud\s+×1/);
});

test("a clean scratch passes; leftovers and a non-streamed model call are BOTH reported", async () => {
  await expect(checkRun({ scratchRoot: root })).resolves.toBeUndefined();
  mkdirSync(join(root, "x", ".tmp", "leak-1-1"), { recursive: true });
  const log = join(root, "violations.log");
  writeFileSync(log, "http://127.0.0.1:1/v1/messages\t{}\n");
  await expect(checkRun({ scratchRoot: root, modelCallLog: log })).rejects.toThrow(/left 1 entry[\s\S]*Non-streamed model requests/);
});

test("the checking process's own sandbox is live, not left behind — it goes when that process exits", async () => {
  // tests/_no-live-deployment.cjs gives every process of the run — the runner
  // that runs this teardown included — a `services/.tmp/worker-<pid>` data
  // dir, removed on exit: after the teardown has looked.
  const own = join("services", ".tmp", "worker-4242");
  mkdirSync(join(root, own), { recursive: true });
  await expect(checkRun({ scratchRoot: root, live: [own] })).resolves.toBeUndefined();
  mkdirSync(join(root, "services", ".tmp", "worker-4243"), { recursive: true });
  await expect(checkRun({ scratchRoot: root, live: [own] })).rejects.toThrow(/worker-4243\s+×1/);
});
