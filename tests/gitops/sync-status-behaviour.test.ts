// Settings' Git sync status says what the mounted repository's state is — or
// that it could not be read (found by spec 058 T011, moving sync-status.ts
// onto the process helper).
//
//   npm run test:unit -- tests/gitops/sync-status-behaviour.test.ts
//
// Three defects, each hidden by the one before:
// - sync-status read the repository at `.git-cache/<remoteName>`; a mount's
//   repository is at `.git-cache/<hash of remoteName>` (mount-manager). The
//   path it read never existed.
// - every git failure there was swallowed into a plausible answer: a failed
//   fetch into "0 ahead, 0 behind", a failed status into "no uncommitted
//   changes", a failed check into "no conflict". So every mount read as in
//   sync, always.
// - a conflict was looked for in git's stderr; git prints it on stdout.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { mountRepo, mountCachePath } from "../../src/lib/gitops/mount-manager";
import { getSyncStatus, hasConflict, resolveConflict } from "../../src/lib/gitops/sync-status";

let env: ReturnType<typeof useTestDataDir>;
let scratch: string;
test.beforeEach(() => {
  env = useTestDataDir("sync-status-behaviour");
  scratch = mkdtempSync(path.join(tmpdir(), "bos-058-sync-"));
});
test.afterEach(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A remote with one commit, mounted as `name` and cloned where mounts live. */
function mounted(name: string): { origin: string; repo: string } {
  const origin = path.join(scratch, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(path.join(origin, "f.txt"), "base\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "base");
  mkdirSync(path.join(env.dir, "vfs", "mnt"), { recursive: true });
  mountRepo(name, path.join(env.dir, "vfs", "mnt"), "main");
  const repo = mountCachePath(name);
  rmSync(repo, { recursive: true, force: true });
  git(scratch, "clone", "-q", origin, repo);
  return { origin, repo };
}

test("a remote commit not yet merged reads as one behind", async () => {
  const { origin } = mounted("upstream");
  writeFileSync(path.join(origin, "f.txt"), "newer\n");
  git(origin, "commit", "-qam", "newer");
  const status = await getSyncStatus("upstream");
  expect(status.localBehind).toBe(1);
  expect(status.localAhead).toBe(0);
});

test("a fetch that fails is an error, not 'in sync'", async () => {
  const { origin } = mounted("upstream");
  rmSync(origin, { recursive: true, force: true });
  await expect(getSyncStatus("upstream")).rejects.toMatchObject({ code: "GIT_FETCH_FAILED" });
});

test("a conflict is found — git reports it on stdout — and the dry run leaves no merge behind", async () => {
  const { origin, repo } = mounted("upstream");
  writeFileSync(path.join(origin, "f.txt"), "theirs\n");
  git(origin, "commit", "-qam", "theirs");
  writeFileSync(path.join(repo, "f.txt"), "ours\n");
  git(repo, "commit", "-qam", "ours");
  git(repo, "fetch", "-q", "origin");
  expect(await hasConflict("upstream")).toBe(true);
  expect(existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
});

test("an up-to-date mount has no conflict, and checking it is no failure", async () => {
  mounted("upstream");
  expect(await hasConflict("upstream")).toBe(false);
});

test("resolving with merge reports the conflict and leaves the repository as it was", async () => {
  const { origin, repo } = mounted("upstream");
  writeFileSync(path.join(origin, "f.txt"), "theirs\n");
  git(origin, "commit", "-qam", "theirs");
  writeFileSync(path.join(repo, "f.txt"), "ours\n");
  git(repo, "commit", "-qam", "ours");
  git(repo, "fetch", "-q", "origin");
  expect(await resolveConflict("upstream", "merge")).toEqual({ status: "conflict" });
  expect(existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
});
