// One helper per server process: started on first use, shared, replaced when
// it dies — and a call it was running fails with the cause, never re-run (spec
// 058 FR-001, FR-005, FR-010, Q-6; design §8 rows 6, 7, 9).
//
//   npm run test:unit -- tests/process/helper-lifecycle.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { once } from "node:events";
import { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { execFile, start, _helperPidForTests, _inFlightPidsForTests, _setHelperPathForTests } from "../../src/lib/process";
import { freshModule } from "../services/_fresh-module";
import { captureLogs } from "../_capture-logs";
import { alive, startParent, tempDir, until } from "./_fixture";

test.describe.configure({ mode: "default" });

test("calls share one helper — across module instances too — and every child is the helper's", async () => {
  await execFile("true", []);
  const helper = _helperPidForTests();
  expect(helper, "a helper is running").not.toBeNull();
  expect(helper).not.toBe(process.pid);
  await execFile("true", []);
  expect(_helperPidForTests()).toBe(helper);
  const second = freshModule<typeof import("../../src/lib/process")>(require.resolve("../../src/lib/process"));
  await second.execFile("true", []);
  expect(second._helperPidForTests()).toBe(helper);
  expect((await execFile("sh", ["-c", "echo $PPID"])).stdout.trim()).toBe(String(helper));
});

test("the helper's start is logged once; its loss fails the calls in flight with the cause, once, and the next call gets a new helper", async () => {
  test.setTimeout(30_000);
  const dir = tempDir("helper-loss");
  try {
    await execFile("true", []);
    const helper = _helperPidForTests()!;
    const marker = path.join(dir, "ran");
    const { result, records } = await captureLogs(async () => {
      const appended = execFile("sh", ["-c", `echo x >> ${marker}; sleep 30`]);
      const cat = start("cat", [], { stderr: "pipe" });
      await once(cat, "spawn");
      // As with a real pipe whose reader died (EPIPE): the pending write fails,
      // and the stream reports it.
      let stdinStreamError: unknown;
      cat.stdin!.on("error", (err) => (stdinStreamError = err));
      const stdinFailed = new Promise<Error | null | undefined>((resolve) => cat.stdin!.write(Buffer.alloc(4 * 1024 * 1024), resolve));
      const catEvents: string[] = [];
      cat.on("error", () => catEvents.push("error"));
      cat.on("close", () => catEvents.push("close"));
      while (_inFlightPidsForTests().length < 2) await new Promise((r) => setTimeout(r, 20));
      const children = _inFlightPidsForTests();
      process.kill(helper, "SIGKILL");
      const err = (await appended.catch((e: unknown) => e)) as Error & { code?: string; cause?: unknown };
      await until(() => catEvents.length === 2, 3000);
      return { err, catEvents, stdinError: await stdinFailed, stdinStreamError, children };
    });
    expect(result.err.code).toBe("ERR_PROCESS_HELPER");
    expect(String(result.err.message)).toMatch(/SIGKILL/);
    expect(result.catEvents).toEqual(["error", "close"]);
    expect(result.stdinError, "a write pending on the lost child settles with an error").toBeInstanceOf(Error);
    expect(result.stdinStreamError, "…which the stream reports, as it would EPIPE").toBe(result.stdinError);
    expect(await until(() => result.children.every((p) => !alive(p)), 6500), "the dead helper's children are terminated").toBe(true);
    expect(records.filter((r) => r.component === "process" && /exited/.test(r.msg))).toHaveLength(1);
    const next = await execFile("sh", ["-c", "echo ok"]);
    expect(next.stdout).toBe("ok\n");
    expect(_helperPidForTests()).not.toBe(helper);
    expect(readFileSync(marker, "utf8"), "the lost call was not re-run").toBe("x\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a script that made one call exits on its own: an idle helper keeps nothing alive", async () => {
  const dir = tempDir("one-call");
  try {
    const { child } = await startParent("one-call", dir);
    const exited = await Promise.race([once(child, "exit").then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
    expect(exited).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("while connected, the helper ignores SIGTERM — its lifetime is its parent's", async () => {
  await execFile("true", []);
  const helper = _helperPidForTests()!;
  process.kill(helper, "SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  expect((await execFile("sh", ["-c", "echo still"])).stdout).toBe("still\n");
  expect(_helperPidForTests()).toBe(helper);
});

test("the helper runs without the server's NODE_OPTIONS; a child given the caller's env still has them", async () => {
  expect(process.env.NODE_OPTIONS, "the unit suite sets NODE_OPTIONS").toBeTruthy();
  await execFile("true", []);
  const environ = readFileSync(`/proc/${_helperPidForTests()}/environ`, "utf8").split("\0");
  expect(environ.some((v) => v.startsWith("NODE_OPTIONS="))).toBe(false);
  expect((await execFile("sh", ["-c", "echo \"$NODE_OPTIONS\""])).stdout.trim()).toBe(process.env.NODE_OPTIONS);
});

test("a helper that cannot start fails the call with the cause — and the server spawns nothing itself", async () => {
  await execFile("true", []);
  const running = _helperPidForTests()!;
  _setHelperPathForTests("/nope/process-helper.mjs");
  const realSpawn = ChildProcess.prototype.spawn;
  let spawns = 0;
  ChildProcess.prototype.spawn = function (this: ChildProcess, ...args: Parameters<typeof realSpawn>) {
    spawns++;
    return realSpawn.apply(this, args);
  };
  try {
    process.kill(running, "SIGKILL");
    await until(() => _helperPidForTests() !== running, 3000);
    const err = (await execFile("sh", ["-c", "echo never"]).catch((e: unknown) => e)) as Error & { code?: string };
    expect(err.code).toBe("ERR_PROCESS_HELPER");
    expect(err.message).toMatch(/not found/);
    expect(spawns, "no fallback to spawning from the server").toBe(0);
  } finally {
    ChildProcess.prototype.spawn = realSpawn;
    _setHelperPathForTests(null);
  }
  expect((await execFile("sh", ["-c", "echo back"])).stdout).toBe("back\n");
});
