// The process module's execFile is Node's execFile — every result and every
// failure a caller can inspect is the same (spec 058 FR-002, FR-004; design §8
// rows 1–2).
//
//   npm run test:unit -- tests/process/exec-file-parity.test.ts
//
// The module runs Node's real execFile in a helper process and ships the
// outcome back. Node's IPC (advanced serialization) keeps an Error's class and
// message but DROPS its own properties — code, killed, signal, cmd, errno — so
// a rebuild that forgot one would hand callers an error whose `code` is
// undefined: `err.code === "ENOENT"` (dev-harness), `typeof err.code`
// (datafs probe), `err.killed` (the service load check) would all misread it.
// This file is the oracle: each case runs through Node directly and through the
// module, and the two must be indistinguishable.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "../../src/lib/process";
import { captureLogs } from "../_capture-logs";

const direct = promisify(nodeExecFile);

type Outcome = { ok: true; stdout: unknown; stderr: unknown } | { ok: false; ctor: string; message: string; props: Record<string, unknown>; stdout: unknown; stderr: unknown };

async function outcome(run: () => Promise<{ stdout: unknown; stderr: unknown }>): Promise<Outcome> {
  try {
    const { stdout, stderr } = await run();
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as Error & Record<string, unknown>;
    const props: Record<string, unknown> = {};
    for (const key of Object.keys(e)) if (key !== "stdout" && key !== "stderr") props[key] = e[key];
    return { ok: false, ctor: e.constructor.name, message: e.message, props, stdout: e.stdout, stderr: e.stderr };
  }
}

const CASES: { name: string; file: string; args: string[]; options?: Record<string, unknown> }[] = [
  { name: "exit 0", file: "sh", args: ["-c", "echo out; echo err >&2"] },
  { name: "exit 3 with output", file: "sh", args: ["-c", "echo out; echo err >&2; exit 3"] },
  { name: "a binary that does not exist", file: "bos-no-such-binary-058", args: ["x"] },
  { name: "timeout with SIGKILL", file: "sleep", args: ["5"], options: { timeout: 200, killSignal: "SIGKILL" } },
  { name: "timeout with the default signal", file: "sleep", args: ["5"], options: { timeout: 200 } },
  { name: "maxBuffer exceeded", file: "sh", args: ["-c", "head -c 4096 /dev/zero | tr '\\0' a"], options: { maxBuffer: 1024 } },
  { name: "maxBuffer Infinity, 5 MiB", file: "sh", args: ["-c", "head -c 5242880 /dev/zero | tr '\\0' a"], options: { maxBuffer: Infinity } },
  { name: "a Buffer result", file: "printf", args: ["\\377\\000\\200"], options: { encoding: "buffer" } },
  { name: "cwd", file: "pwd", args: [], options: { cwd: "/tmp" } },
  { name: "an explicit env", file: "sh", args: ["-c", "echo \"$ONLY_THIS\"; env | wc -l"], options: { env: { ONLY_THIS: "x", PATH: process.env.PATH } } },
];

for (const c of CASES) {
  test(`same outcome as Node's execFile: ${c.name}`, async () => {
    const want = await outcome(() => direct(c.file, c.args, { encoding: "utf8", ...c.options }) as Promise<{ stdout: unknown; stderr: unknown }>);
    const got = await outcome(() => execFile(c.file, c.args, c.options as never));
    expect(got).toEqual(want);
  });
}

test("a call's own failure is the caller's to report: the module logs nothing about it", async () => {
  const { records } = await captureLogs(async () => {
    await execFile("sh", ["-c", "exit 3"]).catch((err: Error) => err);
    await execFile("bos-no-such-binary-058", []).catch((err: Error) => err);
  });
  expect(records.filter((r) => r.component === "process" && r.msg !== "process helper started")).toEqual([]);
});

test("a variable set after the helper started reaches a child given no env; an explicit env hides it", async () => {
  await execFile("true", []); // the helper exists from here on
  process.env.BOS_058_LATE = "late";
  try {
    expect((await execFile("sh", ["-c", "echo \"$BOS_058_LATE\""])).stdout).toBe("late\n");
    expect((await execFile("sh", ["-c", "echo \"[$BOS_058_LATE]\""], { env: { PATH: process.env.PATH } })).stdout).toBe("[]\n");
  } finally {
    delete process.env.BOS_058_LATE;
  }
});

test("the binary is looked up on the call's own PATH", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bos-058-path-"));
  try {
    writeFileSync(path.join(dir, "bos-058-shim"), "#!/bin/sh\necho shim\n");
    chmodSync(path.join(dir, "bos-058-shim"), 0o755);
    await execFile("true", []);
    expect((await execFile("bos-058-shim", [], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })).stdout).toBe("shim\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
