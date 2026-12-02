// `gitLock` excludes ACROSS PROCESSES, not just within one (063 FR-001;
// design §2.3, §8 row 12).
//
//   npm run test:unit -- tests/gitops/git-lock-atomic.test.ts
//
// It did not. `GitLock.acquire` consulted `this.held` — an in-memory Map — for
// mutual exclusion, and wrote the `.git-lock` file unconditionally afterwards
// (`lock.ts:119`). The file was never read to EXCLUDE anyone, only to notice
// that an old one had gone stale. Across two processes there was therefore no
// exclusion at all: both read nothing in their own map, both proceeded, both
// wrote the file, and the second overwrote the first's record.
//
// That is not hypothetical. The spec stores under BOS_SPECS_ROOT are shared,
// and `auto-push.ts`, `reconcile.ts` and `remote-sync.ts` all take this lock on
// them from whichever process is running — base and a preview both do.
//
// Two REAL processes, because one process cannot reproduce it: the in-memory
// map is correct within a process, which is exactly what made this survive.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { runTwoProcesses, markerLines, overlapped } from "../locks/_two-processes";

test("two processes cannot hold one repo's git lock at once", async () => {
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("git-lock-atomic");
  const repo = path.join(dir, "repo");
  mkdirSync(repo, { recursive: true });

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "git-lock",
    count: 2,
    holdMs: 600,
    env: () => ({ CHILD_REPO: repo }),
  });
  try {
    await run.settle();
    const lines = markerLines(run.marker);

    // Both ran — otherwise "no overlap" would be true for the wrong reason.
    expect(lines.filter((l) => l.startsWith("IN "))).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith("OUT "))).toHaveLength(2);
    // And they did not overlap. This is the assertion: the ORDER, not the
    // count — the count is the same whether or not anything excluded anything.
    expect(overlapped(lines), `the two processes overlapped:\n${lines.join("\n")}`).toBe(false);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("different repos still run in parallel", async () => {
  // The lock is per repo, and must stay so: serialising every git operation in
  // the container would be a different and much worse thing than fixing the
  // atomicity.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("git-lock-parallel");
  for (const name of ["a", "b"]) mkdirSync(path.join(dir, name), { recursive: true });

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "git-lock",
    count: 2,
    holdMs: 600,
    env: (i) => ({ CHILD_REPO: path.join(dir, i === 0 ? "a" : "b") }),
  });
  try {
    await run.settle();
    const lines = markerLines(run.marker);
    expect(lines.filter((l) => l.startsWith("IN "))).toHaveLength(2);
    expect(overlapped(lines), `two different repos were serialised:\n${lines.join("\n")}`).toBe(true);
  } finally {
    run.kill();
    await cleanup();
  }
});
