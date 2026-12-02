// A commit whose changes another writer already committed is no failure (spec
// 058 FR-009, C-4).
//
//   npm run test:unit -- tests/specs/commit-nothing-to-commit.test.ts
//
// commitAll and commitScoped (src/lib/gitfs/store.ts) handle exactly this race:
// a concurrent writer commits the staged changes between the status check and
// the commit. They recognised it by reading "nothing to commit" from
// `err.stderr` — git prints it on STDOUT, and stderr is the empty string, so
// `String(err.stderr ?? …)` was "" and the race was thrown as a failure.
// A git shim on PATH plays the concurrent writer.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitAll, commitScoped } from "../../src/lib/gitfs/store";

let dir: string;
let before: string | undefined;
test.beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bos-058-commit-"));
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(path.join(dir, "shim"));
  writeFileSync(
    path.join(dir, "shim", "git"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "commit" ]; then ${realGit} "$@" >/dev/null 2>&1; break; fi; done\nexec ${realGit} "$@"\n`,
  );
  chmodSync(path.join(dir, "shim", "git"), 0o755);
  before = process.env.PATH;
});
test.afterEach(() => {
  process.env.PATH = before;
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

test("commitAll: the changes were committed by someone else meanwhile — resolved, not thrown", async () => {
  const root = path.join(dir, "store");
  mkdirSync(root);
  git(root, "init", "-q");
  writeFileSync(path.join(root, "a.md"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  writeFileSync(path.join(root, "a.md"), "changed\n");
  process.env.PATH = `${path.join(dir, "shim")}:${before}`;
  await expect(commitAll(root, "save a")).resolves.toBeUndefined();
});

test("commitScoped: the same race inside a shared repository — resolved, not thrown", async () => {
  const repo = path.join(dir, "shared");
  mkdirSync(path.join(repo, "items", "x"), { recursive: true });
  git(repo, "init", "-q");
  writeFileSync(path.join(repo, "items", "x", "spec.md"), "s\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  writeFileSync(path.join(repo, "items", "x", "spec.md"), "changed\n");
  process.env.PATH = `${path.join(dir, "shim")}:${before}`;
  await expect(commitScoped(path.join(repo, "items", "x"), "save x")).resolves.toBeUndefined();
});
