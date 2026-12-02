// Child of startup-sweep-awaited.test.ts: run ensureSystemMounts in a fresh
// process against the data dir in argv, and report the git status of user-specs and of each worktree in argv the
// moment it returns. Bundled by tests/scheduler/_bundle.ts.

import { execFileSync } from "node:child_process";
import path from "node:path";

async function main(): Promise<void> {
  const dir = process.argv[2];
  process.env.BOS_DATA_DIR = dir;
  process.env.BOS_CANONICAL_DATA = dir;
  process.env.BOS_SPECS_ROOT = path.join(dir, "specs");
  const { ensureSystemMounts } = await import("../../src/lib/specs/spec-mount");
  await ensureSystemMounts();
  const trees = [path.join(dir, "specs", "user-specs"), ...process.argv.slice(3)];
  const status = trees.map((cwd) => execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }));
  process.stdout.write(`${JSON.stringify({ status })}\n`);
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
