// A file a draft branch does not have reads as absent; every other failure of
// the read is a failure (found by 057 T059: pipeline.ts read a draft's
// artifacts with `readFileAt(...).catch(() => "")`, so a missing ref or a
// broken repository showed as an empty spec).
//
//   npm run test:unit -- tests/specs/store-git-absent-at-ref.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { isAbsentAtRef, readFileAtBranch } from "../../src/lib/specs/store-git";

let root: string;
test.beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "absent-at-ref-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
  git("init", "-q", "-b", "master");
  mkdirSync(path.join(root, "p", "001-x"), { recursive: true });
  writeFileSync(path.join(root, "p", "001-x", "spec.md"), "# x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  git("branch", "bos/testfixture-draft");
  writeFileSync(path.join(root, "p", "001-x", "plan.md"), "# only on disk\n");
});
test.afterAll(() => rmSync(root, { recursive: true, force: true }));

const failureOf = async (rel: string, branch = "bos/testfixture-draft") => {
  try {
    await readFileAtBranch(root, branch, rel);
  } catch (err) {
    return err;
  }
  throw new Error(`reading ${rel} at ${branch} did not fail`);
};

test("a path the branch does not have is absent", async () => {
  expect(isAbsentAtRef(await failureOf("p/001-x/tasks.md"))).toBe(true);
});

test("a path on disk but not on the branch is absent", async () => {
  expect(isAbsentAtRef(await failureOf("p/001-x/plan.md"))).toBe(true);
});

test("a branch that does not exist is not an absent file", async () => {
  expect(isAbsentAtRef(await failureOf("p/001-x/spec.md", "bos/testfixture-nowhere"))).toBe(false);
});

test("anything that is not a git failure is not an absent file", () => {
  expect(isAbsentAtRef(new Error("does not exist in"))).toBe(false);
  expect(isAbsentAtRef(undefined)).toBe(false);
});
