// Reproduction: a unit test committed the developer's whole uncommitted
// working tree into the BOS repo, on a fixture branch it had switched BOS to.
//
// Test data dirs live INSIDE the checkout (tests/services/.tmp/…, see
// tests/services/_test-env.ts), and git finds a repository by walking up from
// its cwd. So a test that runs git in a directory it believes is its own repo —
// one that was never `git init`ed because an earlier step failed — operates on
// the BOS repo instead:
//
//   tests/specs/history.test.ts       commitDirect(userAppsRoot, …)
//                                       git add -A; git commit -m "spec: write spec.md"
//   tests/specs/item-stores.test.ts   git(userAppsRoot, ["checkout", "-b", "bos/testfixture-some-feature"])
//
// Together they switched the developer's checkout to
// `bos/testfixture-some-feature` and committed 145 changed files as
// "t <t@t>: spec: write spec.md". Inside a live BOS the checkout is the
// deployment's own repo.
//
// The guard (tests/_no-live-deployment.cjs) puts the checkout's root in
// GIT_CEILING_DIRECTORIES, which every git a test or the code under test
// spawns inherits: git started below the root can no longer climb into it, so
// a missing repo is "not a git repository" — a loud failure — instead of BOS.
//
//   npm run test:unit -- tests/specs/unit-suite-never-commits-to-bos.test.ts
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { join, resolve } from "path";
import { mkdirSync } from "fs";
import { useTestDataDir } from "../services/_test-env";

const REPO_ROOT = resolve(__dirname, "..", "..");

const gitIn = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

test("git run in a test's data dir that is not a repo does not find the BOS repo", async () => {
  const { dir, cleanup } = useTestDataDir("never-commits-to-bos");
  try {
    const notARepo = join(dir, "user-apps");
    mkdirSync(notARepo, { recursive: true });
    expect(() => gitIn(notARepo, ["rev-parse", "--show-toplevel"])).toThrow(/not a git repository/);
  } finally {
    await cleanup();
  }
});

test("a test's own repo, and the checkout itself from its root, still work", async () => {
  const { dir, cleanup } = useTestDataDir("never-commits-to-bos-own");
  try {
    const own = join(dir, "own");
    mkdirSync(own, { recursive: true });
    gitIn(own, ["init", "-q"]);
    expect(gitIn(own, ["rev-parse", "--show-toplevel"])).toBe(own);
    expect(gitIn(REPO_ROOT, ["rev-parse", "--show-toplevel"])).toBe(REPO_ROOT);
  } finally {
    await cleanup();
  }
});
