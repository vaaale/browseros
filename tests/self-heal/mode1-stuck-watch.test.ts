// A scheduled Mode-1 review loops with nobody watching.
//
// `runDiagnostician` (Mode 2) builds a run observer and passes its sink as
// `onEvent`, so the deterministic StuckDetector sees every tool call
// (diagnostician.ts:272-278). `runMode1Review` calls `runSubAgent` with no
// `onEvent` at all — so the one scheduled path that reviews ordinary
// conversations is the one path that cannot notice itself looping.
//
// That is not hypothetical. The reviewer in c-mv1bqfv7g39c called
// `conversation_page(page 11)` fourteen times with identical arguments, each
// one pulling 1.1 MB that compaction immediately force-cleared, and ran until
// it gave up. prod has `stuckDetector.repeatCalls: 3` configured the whole
// time — the detector simply was not attached to that kind of run.
//
// Mode 1 has no case to annotate, so the observer's case bookkeeping does not
// apply; what it needs is the detector itself plus a verdict the scheduled pass
// can report. A stuck review must come back as a FAILURE, both so the job's
// output says so and so the watermark does not record a review that read
// nothing.
//
//   npm run test:unit -- tests/self-heal/mode1-stuck-watch.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import * as diag from "../../src/lib/self-heal/diagnostician";
import { useSelfHealTestRoot } from "./_test-env";
import type { Agent } from "../../src/lib/agent/subagents/types";

const agent = { id: "conversation-reviewer", name: "Conversation Reviewer", type: "local", tools: [] } as unknown as Agent;

test.afterEach(() => {
  diag._setAgentLayerForTests(null);
});

test("a Mode-1 review that repeats one call is reported as stuck, not as done", async () => {
  const root = useSelfHealTestRoot("mode1-stuck");
  try {
    root.writeConfig({ enabled: true, "stuckDetector.repeatCalls": 3 });
    diag._setAgentLayerForTests({
      getAgent: async () => agent,
      runSubAgent: async (_a, task, opts) => {
        opts?.onEvent?.({
          type: "run_started",
          runId: "headless-mode1-loop",
          agentId: "conversation-reviewer",
          startedAt: new Date().toISOString(),
        });
        // The production loop, exactly: same tool, same arguments, nothing in
        // between.
        for (let i = 0; i < 5; i++) opts?.onEvent?.({ tool: "conversation_page", input: { conversationId: "c-x", page: 11 } });
        return {
          agent: agent.name,
          type: "local",
          task,
          output: "",
          steps: 5,
          toolCalls: [],
          runId: "headless-mode1-loop",
          endedReason: "completed",
        };
      },
    });

    const result = await diag.runMode1Review("c-x");
    expect(result.ok, "a review that read nothing must not count as a completed review").toBe(false);
    expect(result.error).toMatch(/stuck/i);
    expect(result.error, "name the call so the report is actionable").toContain("conversation_page");
  } finally {
    await root.cleanup();
  }
});

test("an ordinary Mode-1 review is unaffected", async () => {
  const root = useSelfHealTestRoot("mode1-stuck-clean");
  try {
    root.writeConfig({ enabled: true, "stuckDetector.repeatCalls": 3 });
    diag._setAgentLayerForTests({
      getAgent: async () => agent,
      runSubAgent: async (_a, task, opts) => {
        opts?.onEvent?.({
          type: "run_started",
          runId: "headless-mode1-ok",
          agentId: "conversation-reviewer",
          startedAt: new Date().toISOString(),
        });
        opts?.onEvent?.({ tool: "conversation_query", input: { conversationId: "c-x", tool: "web_search" } });
        opts?.onEvent?.({ tool: "conversation_event", input: { conversationId: "c-x", path: "m3.t0.e1" } });
        return {
          agent: agent.name,
          type: "local",
          task,
          output: "reviewed",
          steps: 2,
          toolCalls: [],
          runId: "headless-mode1-ok",
          endedReason: "completed",
        };
      },
    });

    expect((await diag.runMode1Review("c-x")).ok).toBe(true);
  } finally {
    await root.cleanup();
  }
});

test("a run that burns its whole step budget is stuck too (FR-033(b))", async () => {
  const root = useSelfHealTestRoot("mode1-stuck-maxsteps");
  try {
    root.writeConfig({ enabled: true, "stuckDetector.repeatCalls": 3 });
    diag._setAgentLayerForTests({
      getAgent: async () => agent,
      runSubAgent: async (_a, task) => ({
        agent: agent.name,
        type: "local",
        task,
        output: "",
        steps: 40,
        toolCalls: [],
        runId: "headless-mode1-maxsteps",
        endedReason: "max_steps",
      }),
    });

    const result = await diag.runMode1Review("c-x");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/step budget|max.?steps/i);
  } finally {
    await root.cleanup();
  }
});
