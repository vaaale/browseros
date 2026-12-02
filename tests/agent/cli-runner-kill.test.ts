// The Claude CLI harness runs through the process helper, and Stop still stops
// it (spec 058, design §8 row 17).
//
//   npm run test:unit -- tests/agent/cli-runner-kill.test.ts
//
// runClaudeCli spawned `claude` from the server, and every kill was wrapped:
//
//   try { child.kill(signal); } catch { /* already gone */ }
//
// Through the helper the child is a ChildHandle, whose kill() does not throw
// for a gone child. What must survive the move is ADR-11's abort: SIGTERM,
// then SIGKILL after SIGKILL_GRACE_MS for a harness wedged past its SIGTERM —
// with the run's events streamed while it runs, not at exit.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { runClaudeAgent } from "../../src/lib/agent/subagents/claude-runner";
import { abortHeadlessRun, hasRun } from "../../src/lib/agent/subagents/run-registry";
import { _helperPidForTests, _inFlightPidsForTests } from "../../src/lib/process";
import type { Agent, SubAgentEvent } from "../../src/lib/agent/subagents/types";

const agent: Agent = {
  id: "cli-kill-probe",
  name: "CLI Kill Probe",
  description: "d",
  type: "claude",
  systemPrompt: "probe",
  ephemeral: true,
} as Agent;

test("an aborted CLI run gets SIGTERM, then SIGKILL after the grace; its events arrived while it ran", async () => {
  test.setTimeout(30_000);
  const { dir, cleanup } = useTestDataDir("cli-runner-kill");
  const path = process.env.PATH;
  try {
    const bin = join(dir, "bin");
    const marks = join(dir, "marks");
    mkdirSync(bin, { recursive: true });
    // A harness wedged past its SIGTERM: notes it, keeps running.
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
echo $$ > ${JSON.stringify(marks)}.pid
trap 'echo term >> ${JSON.stringify(marks)}' TERM
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"app/index.html"}}]}}'
while true; do sleep 0.1; done
`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${path}`; // read at call time (FR-004)

    const runId = `cli-kill-${Date.now()}`;
    const events: SubAgentEvent[] = [];
    let toolCallSeen: () => void = () => {};
    const sawToolCall = new Promise<void>((resolve) => (toolCallSeen = resolve));
    const running = runClaudeAgent(agent, "Write a bos app project in a staging directory: a static page.", {
      contentOnly: true,
      runId,
      onEvent: (ev) => {
        events.push(ev);
        if ((ev as { tool?: string }).tool === "Write") toolCallSeen();
      },
    });

    await sawToolCall; // streamed, while the harness is still running
    const pid = Number(readFileSync(`${marks}.pid`, "utf8"));
    expect(_inFlightPidsForTests(), "the harness runs under the process helper").toContain(pid);
    expect(hasRun(runId)).toBe(true);

    const abortedAt = Date.now();
    expect(abortHeadlessRun(runId)).toBe(true);
    const result = await running;
    const took = Date.now() - abortedAt;

    expect(result).toMatchObject({ endedReason: "cancelled", aborted: true, runId });
    expect(existsSync(marks) && readFileSync(marks, "utf8"), "SIGTERM reached it first").toContain("term");
    expect(took, "SIGKILL waited out the grace").toBeGreaterThanOrEqual(4_500);
    expect(took).toBeLessThan(15_000);
    expect(events.some((ev) => (ev as { tool?: string }).tool === "Write")).toBe(true);
  } finally {
    process.env.PATH = path;
    await cleanup();
  }
});

test("a helper that dies under a CLI run is named as that, not as a CLI that is not installed", async () => {
  test.setTimeout(30_000);
  const { dir, cleanup } = useTestDataDir("cli-runner-helper-lost");
  const path = process.env.PATH;
  try {
    const bin = join(dir, "bin");
    const started = join(dir, "started");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ntouch ${JSON.stringify(started)}\nwhile true; do sleep 0.1; done\n`);
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${path}`;

    const running = runClaudeAgent(agent, "Write a bos app project in a staging directory: a static page.", { contentOnly: true });
    const deadline = Date.now() + 10_000;
    while (!existsSync(started) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    process.kill(_helperPidForTests()!, "SIGKILL");
    const result = await running;

    expect(result.endedReason).toBe("error");
    expect(result.error).toMatch(/process helper exited/);
    expect(result.error).not.toMatch(/installed and on PATH/);
  } finally {
    process.env.PATH = path;
    await cleanup();
  }
});
