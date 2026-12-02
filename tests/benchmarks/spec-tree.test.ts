// Build Studio's tree for a store with a draft branch, in a big process
// (spec 058 SC-002: "well under a second", 3.5 s before).
//
//   npm run test:bench -- tests/benchmarks/spec-tree.test.ts
//
// Here, not in e2e/058: an absolute wall-clock budget means something only
// with the machine to itself. In the full e2e run the same tree took 400-700 ms
// median against ~36 ms on a quiet rig — the other worker's load, not the
// tree — and failed two runs out of three. What made it 3.5 s was one fork of
// the server per git question, and a fork's cost grows with the process: this
// grows the worker to ~2 GB first (as spawn-helper.test.ts does), so a tree
// that forked again would show it. tests/process/no-direct-spawn.test.ts pins
// the mechanism itself (the tree starts no process here), deterministically.

// FIRST, so `@/…` imports resolve (test:bench does not preload the paths shim).
import "../_tsconfig-paths.cjs";
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { useTestDataDir } from "../services/_test-env";
import { specTree } from "../../src/lib/specs/pipeline";
import { specsRoot } from "../../src/os/specs-dir";

const MIB = 1024 * 1024;
const RUNS = 10;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

test("at ~2 GB resident, the tree of a store with a draft branch answers in well under a second", async () => {
  test.setTimeout(120_000);
  const { cleanup } = useTestDataDir("bench-spec-tree");
  // Resident, not just reserved: Buffer.alloc zero-fills, touching every page.
  const ballast = Array.from({ length: 32 }, () => Buffer.alloc(64 * MIB, 1));
  try {
    await specTree(); // seeds the stores
    const repo = path.join(specsRoot(), "user-specs");
    const base = git(repo, "symbolic-ref", "--short", "HEAD");
    git(repo, "checkout", "-q", "-b", "bos/testfixture-bench-tree");
    mkdirSync(path.join(repo, "proj", "001-draft"), { recursive: true });
    writeFileSync(path.join(repo, "proj", "001-draft", "spec.md"), "# Draft\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "draft");
    git(repo, "checkout", "-q", base);
    await specTree(); // warm

    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t = performance.now();
      await specTree();
      times.push(performance.now() - t);
    }
    const median = [...times].sort((a, b) => a - b)[Math.floor(RUNS / 2)];
    console.log(`spec-tree bench: ${JSON.stringify({ rssMiB: Math.round(process.memoryUsage().rss / MIB), median, times: times.map(Math.round) })}`);
    expect(median, `tree times ${times.map(Math.round).join(", ")} ms`).toBeLessThan(250);
  } finally {
    ballast.length = 0;
    await cleanup();
  }
});
