// When BOS's server goes away, the children it started go with it (spec 058
// FR-006, US3-AS3; design §8 rows 8a/8b, ADR-11).
//
//   npm run test:unit -- tests/process/parent-death.test.ts
//
// Today a server crash orphans every child it started: a `run_command`, a
// Claude CLI run, an MCP server keep running with nobody to read them. The
// helper holds an IPC channel to the server; when that closes, however the
// server ended, it SIGTERMs its children, SIGKILLs the ones still alive after
// 5 s, and exits. The fixture here stands in for the server.
//
// Grandchildren (a `sleep` inside `sh -c`) are in scope only under a Supervisor
// stop, which signals the whole group — as today (design §3.5, ADR-11).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, rmSync } from "node:fs";
import { alive, childrenOf, sleep, startParent, tempDir, until } from "./_fixture";

const cmdline = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");

test.describe.configure({ mode: "default" });

test("SIGKILL of the server: its children get SIGTERM, a child that ignores it SIGKILL at 5 s, and the helper exits", async () => {
  test.setTimeout(30_000);
  const dir = tempDir("parent-death");
  const { child, report } = await startParent("children", dir);
  const kids = report.children as number[];
  const sleeper = kids.find((p) => cmdline(p).startsWith("sleep 300"))!;
  const stubborn = kids.find((p) => cmdline(p).includes("trap ''"))!;
  const shell = kids.find((p) => cmdline(p).includes("sleep 301"))!;
  const grandchild = childrenOf(shell)[0];
  try {
    expect(report.helper).not.toBeNull();
    process.kill(report.parent, "SIGKILL");
    expect(await until(() => !alive(sleeper), 2000), "the sleep ends on SIGTERM").toBe(true);
    await sleep(4000 - 2000);
    expect(alive(stubborn), "a child that ignores SIGTERM is still alive before the grace ends").toBe(true);
    expect(await until(() => !alive(stubborn), 3500), "…and is SIGKILLed after it").toBe(true);
    expect(await until(() => !alive(report.helper!), 2000), "the helper exits").toBe(true);
  } finally {
    for (const pid of [sleeper, stubborn, shell, grandchild, report.helper]) if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Supervisor stop (group SIGTERM, then group SIGKILL at 5 s) leaves no descendant, grandchildren included", async () => {
  test.setTimeout(30_000);
  const dir = tempDir("group-stop");
  const { child, report } = await startParent("children", dir);
  const kids = report.children as number[];
  const shell = kids.find((p) => cmdline(p).includes("sleep 301"))!;
  const grandchild = childrenOf(shell)[0];
  const everyone = [report.parent, report.helper!, ...kids, grandchild];
  try {
    process.kill(-report.parent, "SIGTERM");
    if (!(await until(() => everyone.every((p) => !alive(p)), 5000))) process.kill(-report.parent, "SIGKILL");
    expect(await until(() => everyone.every((p) => !alive(p)), 3000), `still alive: ${everyone.filter(alive).join(", ")}`).toBe(true);
  } finally {
    for (const pid of everyone) if (alive(pid)) process.kill(pid, "SIGKILL");
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
