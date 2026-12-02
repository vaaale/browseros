// A spec store's crash-recovery sweep finishes before anything else touches
// the store, and before the mount set-up that started it reports done.
//
//   npm run test:unit -- tests/specs/startup-sweep-awaited.test.ts
//
// Two defects, one line each:
//
//   if (this.sweptOnce) return;  this.sweptOnce = true;     (spec-fs.ts)
//
// marked the sweep done as it STARTED, so a read or write arriving meanwhile
// skipped it and ran its git beside the sweep's `ensureRepo`/`commit` in the
// same repository; and
//
//   for (const fs of await remountSpecStores()) void fs.runStartupSweep();   (spec-mount.ts)
//
// left every sweep running after ensureSystemMounts had returned. The unit
// suite saw it as ENOTEMPTY: a test's data dir could not be removed because
// the sweep was still writing into its `.git` (058, found moving run_command
// onto the process helper). The comment above remountSpecStores already
// records the same pattern breaking `registerRepository`.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { ensureRepo } from "../../src/lib/gitfs/store";
import { SpecFS } from "../../src/os/fs/spec-fs";
import { ensureStores } from "../../src/lib/specs/seed";
import { bundleForChildProcess } from "../scheduler/_bundle";

const status = (cwd: string) => execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });

test("a read that arrives while the sweep runs waits for it", async () => {
  const { dir, cleanup } = useTestDataDir("startup-sweep-concurrent");
  try {
    const root = path.join(dir, "store");
    await ensureRepo(root);
    writeFileSync(path.join(root, "left-by-a-crash.md"), "unsaved\n");
    const specFs = new SpecFS(root, "store", path.join(dir, "worktrees"), true);
    const first = specFs.list("");
    await specFs.list(""); // the second caller
    expect(status(root), "the second read returned before the sweep had committed").toBe("");
    await first;
  } finally {
    await cleanup();
  }
});

test("ensureSystemMounts returns once the stores' sweeps are done", async () => {
  const { dir, cleanup } = useTestDataDir("startup-sweep-mounts");
  try {
    await ensureStores();
    const userStore = path.join(dir, "specs", "user-specs");
    writeFileSync(path.join(userStore, "left-by-a-crash.md"), "unsaved\n");
    // Enough for the sweep to do that it cannot finish before the rest of the
    // mount set-up does: a worktree per draft branch, each with a crash's edit.
    const worktrees: string[] = [];
    for (let i = 0; i < 12; i++) {
      const wt = path.join(dir, "wt", String(i));
      execFileSync("git", ["worktree", "add", "-q", "-b", `bos/testfixture-sweep-${i}`, wt], { cwd: userStore });
      writeFileSync(path.join(wt, "left-by-a-crash.md"), "unsaved\n");
      worktrees.push(wt);
    }
    // A fresh process: ensureSystemMounts runs once per process, and this
    // worker's first call happened long ago.
    const child = await bundleForChildProcess(path.join(__dirname, "_system-mounts-child.ts"), mkdtempSync(path.join(tmpdir(), "bos-sweep-child-")));
    const run = spawnSync(process.execPath, [child, dir, ...worktrees], { cwd: process.cwd(), encoding: "utf8", timeout: 60_000 });
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(run.stdout.trim().split("\n").at(-1)!) as { status: string[] };
    expect(report.status, "status of each tree the moment ensureSystemMounts returned").toEqual(["", ...worktrees.map(() => "")]);
  } finally {
    await cleanup();
  }
});
