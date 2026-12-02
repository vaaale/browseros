// Build Studio's tree reads which `bos/*` draft branches a store has, and its
// current branch, from git's ref files — no git process (found by 057 T059).
//
//   npm run test:unit -- tests/specs/git-refs-on-disk.test.ts
//
// listDraftBranches spawned `git branch --list` and `git symbolic-ref` for
// every store on every tree load, and the tree loads after every operation.
// Inside BOS's server — a Next dev server of ~6 GB, which the Supervisor runs
// in production too — one spawn costs ~500 ms, so a tree of two stores with
// no draft branch at all took 2 s, and up to 15 s under a test run's load
// (e2e/037 ran out of time waiting for it).
//
// The contract is git's own answer: what this reads from disk must equal what
// `git branch --list` and `git symbolic-ref` say, for every way git stores a ref.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { branchesOnDisk, currentBranchOnDisk } from "../../src/lib/gitfs/refs";

let dir: string;
test.beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "git-refs-"));
});
test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function repo(name = "repo", ...init: string[]): string {
  const root = path.join(dir, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "master", ...init);
  git(root, "commit", "-q", "--allow-empty", "-m", "first");
  return root;
}

const gitBranches = (cwd: string) => git(cwd, "branch", "--list", "bos/*", "--format=%(refname:short)").split("\n").filter(Boolean).sort();

test("loose refs, and only under the prefix", async () => {
  const root = repo();
  for (const b of ["bos/testfixture-one", "bos/testfixture-two", "feature/x", "bosx"]) git(root, "branch", b);
  expect(await branchesOnDisk(root, "bos/")).toEqual(gitBranches(root));
  expect(await branchesOnDisk(root, "bos/")).toEqual(["bos/testfixture-one", "bos/testfixture-two"]);
});

test("a nested loose ref is found in its directory", async () => {
  // Under another prefix: a bos/* fixture must be a valid feature branch, and
  // those do not nest — but git's ref directories do, whatever the prefix.
  const root = repo();
  for (const b of ["team/a/nested", "team/b"]) git(root, "branch", b);
  expect(await branchesOnDisk(root, "team/")).toEqual(git(root, "branch", "--list", "team/*", "--format=%(refname:short)").split("\n").sort());
  expect(await branchesOnDisk(root, "team/")).toEqual(["team/a/nested", "team/b"]);
});

test("packed refs, loose ones written after packing, and a deleted packed one", async () => {
  const root = repo();
  git(root, "branch", "bos/testfixture-packed");
  git(root, "branch", "bos/testfixture-gone");
  git(root, "pack-refs", "--all");
  git(root, "branch", "bos/testfixture-loose");
  git(root, "branch", "-D", "bos/testfixture-gone");
  expect(await branchesOnDisk(root, "bos/")).toEqual(gitBranches(root));
  expect(await branchesOnDisk(root, "bos/")).toEqual(["bos/testfixture-loose", "bos/testfixture-packed"]);
});

test("the current branch, and none when HEAD is detached", async () => {
  const root = repo();
  expect(await currentBranchOnDisk(root)).toBe("master");
  git(root, "checkout", "-q", "-b", "bos/testfixture-work");
  expect(await currentBranchOnDisk(root)).toBe(git(root, "symbolic-ref", "--short", "HEAD"));
  git(root, "checkout", "-q", "--detach");
  expect(await currentBranchOnDisk(root)).toBeNull();
});

test("from a linked worktree: its own HEAD, the repository's branches", async () => {
  const root = repo();
  git(root, "branch", "bos/testfixture-one");
  const wt = path.join(dir, "wt");
  git(root, "worktree", "add", "-q", "-b", "bos/testfixture-two", wt);
  expect(await currentBranchOnDisk(wt)).toBe("bos/testfixture-two");
  expect(await branchesOnDisk(wt, "bos/")).toEqual(gitBranches(wt));
});

test("from a store that is a subdirectory of its repository", async () => {
  const root = repo();
  git(root, "branch", "bos/testfixture-one");
  const sub = path.join(root, "openspec", "changes");
  mkdirSync(sub, { recursive: true });
  expect(await currentBranchOnDisk(sub)).toBe("master");
  expect(await branchesOnDisk(sub, "bos/")).toEqual(["bos/testfixture-one"]);
});

test("from a symlink to a subdirectory of its repository — git starts from where it points", async () => {
  const root = repo();
  git(root, "branch", "bos/testfixture-one");
  mkdirSync(path.join(root, "openspec"));
  const outside = path.join(dir, "elsewhere");
  mkdirSync(outside);
  const link = path.join(outside, "store");
  symlinkSync(path.join(root, "openspec"), link, "dir");
  expect(await currentBranchOnDisk(link)).toBe("master");
  expect(await branchesOnDisk(link, "bos/")).toEqual(gitBranches(link));
});

test("a directory in no repository is an error, as it is to git", async () => {
  const outside = path.join(dir, "plain");
  mkdirSync(outside);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dir };
  expect(() => execFileSync("git", ["branch"], { cwd: outside, env, stdio: "pipe" })).toThrow();
  const before = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dir;
  try {
    await expect(branchesOnDisk(outside, "bos/")).rejects.toThrow(/not a git repository/);
  } finally {
    if (before === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = before;
  }
});

test("refs git does not keep as files (reftable) are not guessed: the answer is to ask git", async () => {
  const root = repo("reftable", "--ref-format=reftable");
  git(root, "branch", "bos/testfixture-one");
  expect(await branchesOnDisk(root, "bos/")).toBeUndefined();
  expect(await currentBranchOnDisk(root)).toBeUndefined();
});

// Through the function the tree calls: the same drafts whether the refs are
// read from disk or (reftable) asked of git.
for (const format of ["files", "reftable"]) {
  test(`listDraftBranches lists the bos/* branches that changed something (${format} refs)`, async () => {
    const { listDraftBranches } = await import("../../src/lib/specs/store-git");
    const root = repo(`store-${format}`, `--ref-format=${format}`);
    git(root, "branch", "bos/testfixture-unchanged");
    git(root, "checkout", "-q", "-b", "bos/testfixture-changed");
    execFileSync("sh", ["-c", "mkdir -p proj/001-x && echo '# x' > proj/001-x/spec.md"], { cwd: root });
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "draft");
    git(root, "checkout", "-q", "master");
    if (format === "files") git(root, "pack-refs", "--all");
    expect(await listDraftBranches(root)).toEqual(["bos/testfixture-changed"]);
  });
}
