// BOS's own-checkout git helpers answer "no" only for git's own no (spec 058
// design §3.10, row 21).
//
//   npm run test:unit -- tests/gitops/system-git-answers.test.ts
//
// branchHeadSha, isAncestorOf, createFeatureBranch's and deleteFeatureBranch's
// existence probes each read ANY failure as "no such branch" / "not an
// ancestor": a git that could not run at all said "this branch does not
// exist", and deleteFeatureBranch then reported `existed: false`. Read-only
// queries against this checkout.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { branchHeadSha, isAncestorOf } from "../../src/lib/system/git";

const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

test("a branch that does not exist has no head; one that does has its sha", async () => {
  expect(await branchHeadSha("bos/testfixture-no-such-branch")).toBeUndefined();
  const current = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
  expect(await branchHeadSha(current)).toBe(head);
});

test("not an ancestor, and an unknown commit, are both false; an ancestor is true", async () => {
  expect(await isAncestorOf(head, "HEAD")).toBe(true);
  expect(await isAncestorOf("HEAD", `${head}~1`)).toBe(false);
  expect(await isAncestorOf("0123456789abcdef0123456789abcdef01234567", "HEAD")).toBe(false);
});

test("a git that cannot run is a failure, not 'no such branch'", async () => {
  const before = process.env.PATH;
  process.env.PATH = "/bos-058-no-git";
  try {
    await expect(branchHeadSha("bos/testfixture-no-such-branch")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    process.env.PATH = before;
  }
});
