// A command registered to run when the server goes away runs, however it goes
// (spec 058 design §3.5, ADR-6; row 10). Its one user is run_command's
// `docker rm -f <container>`: the shutdown hook it replaces was fire-and-forget,
// and Next exits right after SIGTERM, so containers leaked on every stop and
// every crash.
//
//   npm run test:unit -- tests/process/exit-commands.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { alive, sleep, startParent, tempDir, until } from "./_fixture";

test("a registered command runs when the server is SIGKILLed; a cancelled one does not", async () => {
  test.setTimeout(20_000);
  const dir = tempDir("exit-commands");
  const { child, report } = await startParent("exit-commands", dir);
  try {
    process.kill(report.parent, "SIGKILL");
    expect(await until(() => existsSync(path.join(dir, "A")), 6000), "the registered command ran").toBe(true);
    await sleep(300);
    expect(existsSync(path.join(dir, "B")), "the cancelled one did not").toBe(false);
  } finally {
    if (report.helper && alive(report.helper)) process.kill(report.helper, "SIGKILL");
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a helper that died and was replaced still runs the commands registered before", async () => {
  test.setTimeout(20_000);
  const dir = tempDir("exit-replay");
  const { child, report } = await startParent("exit-replay", dir);
  try {
    expect(report.helper).not.toBe(report.replacedHelper);
    process.kill(report.parent, "SIGKILL");
    expect(await until(() => existsSync(path.join(dir, "A")), 6000)).toBe(true);
  } finally {
    if (report.helper && alive(report.helper)) process.kill(report.helper, "SIGKILL");
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
