// "Pull / Update Source" integrates the fetched tip honestly: what it says
// happened is what happened.
//
//   npm run test:unit -- tests/bastion/source-git.test.ts
//
// integrateByPull (bastion/src/source-git.ts) decided "the local commits
// diverge" from ANY failure of the fast-forward:
//
//   const ff = await git(["merge", "--ff-only", "FETCH_HEAD"]).then(() => true).catch(() => false);
//
// so a fast-forward that failed for another reason — a git lock left by
// another process, a permission error — went on to a real merge, which failed
// the same way, and the user was told the merge "would conflict" and that
// "the checkout was left untouched", about a pull that had no conflict at all.
// The abort on a real conflict was swallowed too (`.catch(() => undefined)`),
// so "left untouched" could be said of a checkout stuck mid-merge.
//
// isValidGitRepo answered `false` — "not a repository" — for any git failure,
// and its caller then WIPES the checkout and re-clones it.

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// The integration logic runs here on a local git (trustedGit) — what is
// tested is what it does to a repository; WHERE it runs on a user's checkout
// (their sandbox, never the Bastion) is tests/bastion/user-git-sandbox.test.ts.
import { integrateByPull, isValidGitRepo, trustedGit } from "../../bastion/src/source-git";

let root: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const noLog = () => undefined;

/** An upstream on `claude` with one commit, a clone of it as the user's src/,
 *  and `n` more upstream commits fetched into src's FETCH_HEAD. */
function upstreamAhead(n: number, file = "a.txt"): { upstream: string; src: string } {
  const upstream = path.join(root, "upstream");
  mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "claude");
  writeFileSync(path.join(upstream, file), "base\n");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "base");
  const src = path.join(root, "src");
  git(root, "clone", "-q", "--branch", "claude", upstream, src);
  for (let i = 0; i < n; i++) {
    writeFileSync(path.join(upstream, file), `upstream ${i}\n`);
    git(upstream, "commit", "-q", "-am", `upstream ${i}`);
  }
  git(src, "fetch", "-q", "origin", "claude");
  return { upstream, src };
}

test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bos-source-git-"));
});
test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a clean checkout behind the remote fast-forwards", async () => {
  const { upstream, src } = upstreamAhead(2);
  await integrateByPull(trustedGit(src), "claude", "claude", noLog);
  expect(git(src, "rev-parse", "HEAD")).toBe(git(upstream, "rev-parse", "HEAD"));
});

test("a fast-forward that fails for another reason says that reason — not a conflict, not a merge", async () => {
  const { src } = upstreamAhead(1);
  const before = git(src, "rev-parse", "HEAD");
  writeFileSync(path.join(src, ".git", "index.lock"), ""); // another git process holds the index

  const err = await integrateByPull(trustedGit(src), "claude", "claude", noLog).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(/index\.lock/);
  expect(err?.message).not.toMatch(/conflict/i);
  expect(git(src, "rev-parse", "HEAD")).toBe(before);
  expect(git(src, "log", "--merges", "--oneline")).toBe("");
});

test("diverged and conflicting: refused, named, and the checkout really is as it was", async () => {
  const { src } = upstreamAhead(1);
  writeFileSync(path.join(src, "a.txt"), "mine\n");
  git(src, "commit", "-q", "-am", "local work");
  const before = git(src, "rev-parse", "HEAD");

  await expect(integrateByPull(trustedGit(src), "claude", "claude", noLog)).rejects.toThrow(/would conflict in:\na\.txt/);
  expect(git(src, "rev-parse", "HEAD")).toBe(before);
  expect(git(src, "status", "--porcelain")).toBe("");
});

test("diverged without a conflict: merged, and the local commit is kept", async () => {
  const { src } = upstreamAhead(1);
  writeFileSync(path.join(src, "b.txt"), "mine\n");
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "local work");

  await integrateByPull(trustedGit(src), "claude", "claude", noLog);
  expect(git(src, "log", "--format=%s")).toMatch(/local work/);
  expect(git(src, "log", "--format=%s")).toMatch(/upstream 0/);
});

test("a directory that is not a repository is reported as not one; a repository as one", async () => {
  const plain = path.join(root, "plain");
  mkdirSync(path.join(plain, ".git"), { recursive: true }); // a half-finished clone
  expect(await isValidGitRepo(trustedGit(plain))).toBe(false);
  const { src } = upstreamAhead(0);
  expect(await isValidGitRepo(trustedGit(src))).toBe(true);
});
