import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { endProcessesUnder } from "../../e2e/rig/rig.mjs";

// A rig whose start failed tears itself down (e2e/rig/rig.mjs `stopRig`): it
// signals the Supervisor's group, pkills `next dev -p <port>` and removes the
// root. When the Supervisor had already died (a base that never became
// healthy is fatal to it), the base server's `next-server` child — its argv
// is "next-server (v16.4.2)", no path, no port — was in no group the stop
// signalled and matched no pattern, and was still writing `.next/dev/cache`
// while the root was removed: `ENOTEMPTY: directory not empty, rmdir
// '/tmp/bos-e2e-rig/repo/.next/dev/cache'` crashed the stop and left the root
// behind (found starting the rig from the 069 worktree, 2026-10-24).
//
// Whatever runs IN the rig's root is the rig's: the stop ends every process
// whose working directory is under it, and waits for them to be gone, before
// it removes the directory they write into.
//
//   npm run test:unit -- tests/specs/e2e-rig-stop-ends-writers.test.ts

let root: string;
let child: ChildProcess | null = null;
test.beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "rig-stop-"));
});
test.afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await fs.rm(root, { recursive: true, force: true });
});

test("a process writing under the root is ended — even one that ignores SIGTERM — and the root can then be removed", async () => {
  const cache = path.join(root, "repo", ".next", "dev", "cache");
  await fs.mkdir(cache, { recursive: true });
  // Writes a new file every few ms, forever, from INSIDE the root; ignores SIGTERM.
  child = spawn(
    process.execPath,
    ["-e", `process.on("SIGTERM", () => {}); let n = 0; setInterval(() => require("fs").writeFileSync("c" + (n++ % 50), "x"), 2);`],
    // The suite's NODE_OPTIONS preload paths are relative to the checkout.
    { cwd: cache, stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } },
  );
  await expect.poll(async () => (await fs.readdir(cache)).length).toBeGreaterThan(3);
  const exited = new Promise((r) => child!.once("exit", r));

  const ended = await endProcessesUnder(path.join(root, "repo"), { graceMs: 300 });

  expect(ended).toContain(child.pid);
  await exited;
  await fs.rm(root, { recursive: true, force: true });
  expect(existsSync(root)).toBe(false);
});

test("nothing under the root: nothing ended", async () => {
  expect(await endProcessesUnder(root, { graceMs: 100 })).toEqual([]);
});
