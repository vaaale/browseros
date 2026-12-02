// BOS's git hub — runGitCommand and the byte-exact reads — runs git through
// the process helper with the same answers as before, and one fewer bug (spec
// 058 US1; design §8 row 12, ADR-8).
//
//   npm run test:unit -- tests/gitops/run-git-through-helper.test.ts
//
// runGit collected output with `stdout += chunk.toString()`: a pipe delivers
// 64 KiB chunks, so a UTF-8 character that straddled a chunk boundary was
// decoded in two halves and came out as two replacement characters — in a
// spec file, a commit message, a diff. One collector now concatenates the
// bytes and decodes once.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runGitCommand, readFileAtRefBuffer, readFileAtRef } from "../../src/lib/gitops/git-ops";
import { ChildProcess } from "node:child_process";

let repo: string;
const content = "a" + "é".repeat(100_000);
const binary = Buffer.from([0xff, 0x00, 0x80, 0x0a, 0x00]);

test.beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), "bos-058-git-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q", "-b", "master");
  writeFileSync(path.join(repo, "utf8.txt"), content);
  writeFileSync(path.join(repo, "big.txt"), "x".repeat(3 * 1024 * 1024));
  writeFileSync(path.join(repo, "bin.dat"), binary);
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
});
test.afterAll(() => rmSync(repo, { recursive: true, force: true }));

test("a UTF-8 character across a chunk boundary decodes intact", async () => {
  const { stdout, exitCode } = await runGitCommand(["show", "HEAD:utf8.txt"], { cwd: repo });
  expect(exitCode).toBe(0);
  expect(stdout).toBe(content);
  expect(await readFileAtRef(repo, "HEAD", "utf8.txt")).toBe(content);
});

test("large output is not truncated", async () => {
  const { stdout } = await runGitCommand(["show", "HEAD:big.txt"], { cwd: repo });
  expect(stdout.length).toBe(3 * 1024 * 1024);
});

test("a byte-exact read is byte-exact; a path the ref lacks is null", async () => {
  expect(await readFileAtRefBuffer(repo, "HEAD", "bin.dat")).toEqual(binary);
  expect(await readFileAtRefBuffer(repo, "HEAD", "nope.txt")).toBeNull();
});

test("a non-zero exit resolves with its code and stderr", async () => {
  const { exitCode, stderr } = await runGitCommand(["rev-parse", "--verify", "no-such-ref"], { cwd: repo });
  expect(exitCode).toBe(128);
  expect(stderr).toMatch(/fatal/);
});

test("git that cannot be run rejects GIT_SPAWN_FAILED", async () => {
  await expect(runGitCommand(["status"], { cwd: repo, env: { PATH: "/bos-058-nowhere" } })).rejects.toMatchObject({ code: "GIT_SPAWN_FAILED" });
});

test("a timeout ends the command and reads as exit 1", async () => {
  const { exitCode } = await runGitCommand(["-c", "alias.slow=!sleep 2", "slow"], { cwd: repo, timeout: 300 });
  expect(exitCode).toBe(1);
});

test("git's stdin is empty, never an open pipe it could wait on", async () => {
  const { stdout } = await runGitCommand(["hash-object", "--stdin"], { cwd: repo, timeout: 5000 });
  expect(stdout).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
});

test("the server spawns nothing itself", async () => {
  await runGitCommand(["status"], { cwd: repo }); // the helper is up
  const realSpawn = ChildProcess.prototype.spawn;
  let spawns = 0;
  ChildProcess.prototype.spawn = function (this: ChildProcess, ...args: Parameters<typeof realSpawn>) {
    spawns++;
    return realSpawn.apply(this, args);
  };
  try {
    await runGitCommand(["status"], { cwd: repo });
    await readFileAtRefBuffer(repo, "HEAD", "bin.dat");
  } finally {
    ChildProcess.prototype.spawn = realSpawn;
  }
  expect(spawns).toBe(0);
});
