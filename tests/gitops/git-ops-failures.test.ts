// git-ops answers "no" only for what is no, and a failure it used to swallow
// reaches the caller (spec 058 design §3.10, row 21; AGENTS.md §1.2).
//
//   npm run test:unit -- tests/gitops/git-ops-failures.test.ts
//
// - A merge whose conflict could not be undone (`merge --abort` failed) threw
//   MERGE_CONFLICT as if the repository were clean again: the abort was
//   `.catch(() => undefined)`. It now says the repository is not restored.
// - scanSymlinkEscapes skipped a directory it could not read and a symlink it
//   could not read — a security scan reporting "no escapes" for what it never
//   checked.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasGitDir, mergeBranch, resolveMainWorktreeRoot, scanSymlinkEscapes } from "../../src/lib/gitops/git-ops";

let dir: string;
test.beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bos-058-gitops-"));
});
test.afterEach(() => {
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A repo with a remote-tracking branch that conflicts with the local one. */
function conflictingRepo(): string {
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(path.join(origin, "f.txt"), "base\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "base");
  const repo = path.join(dir, "repo");
  git(dir, "clone", "-q", origin, repo);
  writeFileSync(path.join(origin, "f.txt"), "theirs\n");
  git(origin, "commit", "-qam", "theirs");
  writeFileSync(path.join(repo, "f.txt"), "ours\n");
  git(repo, "commit", "-qam", "ours");
  git(repo, "fetch", "-q", "origin");
  return repo;
}

test("a merge conflict that was undone says only that it conflicted", async () => {
  const repo = conflictingRepo();
  const err = (await mergeBranch(repo, "origin", "main", "merge").catch((e: unknown) => e)) as { code: string; suggestion?: string };
  expect(err.code).toBe("MERGE_CONFLICT");
  expect(err.suggestion).toBe("Resolve manually or try a different strategy.");
});

test("a merge conflict that could not be undone says the repository is not restored", async () => {
  const repo = conflictingRepo();
  const shimDir = path.join(dir, "shim");
  mkdirSync(shimDir);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(shimDir, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--abort" ] && { echo "fatal: abort refused" >&2; exit 128; }; done\nexec ${realGit} "$@"\n`);
  chmodSync(path.join(shimDir, "git"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${shimDir}:${before}`;
  try {
    const err = (await mergeBranch(repo, "origin", "main", "merge").catch((e: unknown) => e)) as { code: string; suggestion?: string };
    expect(err.code).toBe("MERGE_CONFLICT");
    expect(err.suggestion).toMatch(/The repository could not be restored: .*abort refused/);
  } finally {
    process.env.PATH = before;
  }
});

test("not a repository is git's own no; a missing .git is no", async () => {
  expect(await resolveMainWorktreeRoot(dir)).toBe(dir);
  expect(await hasGitDir(dir)).toBe(false);
  git(dir, "init", "-q");
  expect(await hasGitDir(dir)).toBe(true);
});

test("a symlink scan of a directory it cannot read fails rather than reporting no escapes", async () => {
  test.skip(process.getuid?.() === 0, "root reads every directory");
  mkdirSync(path.join(dir, "tree", "locked"), { recursive: true });
  symlinkSync("/etc/passwd", path.join(dir, "tree", "locked", "out"));
  expect(await scanSymlinkEscapes(path.join(dir, "tree"))).toEqual([path.join(dir, "tree", "locked", "out")]);
  chmodSync(path.join(dir, "tree", "locked"), 0o000);
  try {
    await expect(scanSymlinkEscapes(path.join(dir, "tree"))).rejects.toThrow(/EACCES/);
  } finally {
    chmodSync(path.join(dir, "tree", "locked"), 0o755);
  }
  expect(await scanSymlinkEscapes(path.join(dir, "gone"))).toEqual([]);
});
