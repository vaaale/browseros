// A named delegation's preparation reaches the parent run, and keeps the
// delegation alive while it reports (spec 067 FR-002; design ADR-3
// "Delegations").
//
//   npm run test:unit -- tests/assistant/inner-loop-prepare.test.ts
//
// The reproduction: the inner loop's `emit` forwards the event types it knows
// and DROPS every other one (inner-loop.ts). A delegation whose agent's scope
// selects a `prepareTurn` would prepare in silence — and the delegation tool's
// idle timer, re-armed only by progress, would kill a preparation longer than
// the tool timeout although it was working the whole time.
//
// The delegation runs through runInnerLoop — the one delegation primitive —
// inside a server tool of a real agent loop whose tool timeout is 300 ms (the
// configured one is clamped to at least 10 s, too long to wait for here). Its
// hooks are a real installed item's set, scoped to named delegations.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { runAgentLoop } from "../../src/lib/assistant/agent-loop";
import { runInnerLoop } from "../../src/lib/assistant/inner-loop";
import { runManager } from "../../src/lib/assistant/run-manager";
import { selectRunHooks } from "../../src/lib/assistant/run-hooks";
import type { AssistantTool } from "../../src/lib/assistant/tools";
import type { RunEventInput } from "../../src/lib/assistant/run-events";
import { gateGranting } from "./_gate";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("inner-loop-prepare");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  await resetItemPlugins();
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const ITEM = `inner-prep-${process.pid}`;

test("a named delegation's turn_preparing reaches the parent as the tool's progress, and outlives the tool's 300 ms idle timeout", async () => {
  await installOwnItem({
    id: ITEM,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "turn", scope: { owners: ["bos"], runKinds: ["named-delegation"] }, hooks: {
      // 1 s of work, reporting every 100 ms.
      prepareTurn: async (view, ctx) => {
        for (let i = 1; i <= 10; i++) {
          await new Promise((r) => setTimeout(r, 100));
          ctx.progress("step " + i + " of 10");
        }
      },
    } });
  } };`,
  });

  const conversationId = "c-inner-prepare";
  const parent = runManager().create(conversationId, "root");
  parent.toolTimeoutMs = 300;
  const delegate: AssistantTool = {
    name: "delegate_probe",
    description: "a named delegation",
    parameters: { type: "object", properties: {} },
    execution: "server",
    execute: async (_input, ctx) => {
      const r = await runInnerLoop(parent, ctx, { systemPrompt: async () => "named", gate: gateGranting({}), kind: "named", hookAgentId: "named-agent" }, '@@e2e {"turns":[{"text":"prepared and done"}]}', 4);
      return r.error ? `Error: ${r.error}` : r.output;
    },
  };
  Object.assign(parent.tools, { delegate_probe: delegate });

  const events: RunEventInput[] = [];
  let turn = 0;
  const result = await runAgentLoop(
    {
      runId: parent.id,
      conversationId,
      agentId: "root",
      signal: parent.abort.signal,
      emit: (e) => void events.push(e),
      streamTurn: async () =>
        ++turn === 1 ? { text: "", toolCalls: [{ id: "call-1", name: "delegate_probe", arguments: "{}" }] } : { text: "the end", toolCalls: [] },
      composeSystem: async () => "root",
      tools: parent.tools,
      gate: gateGranting(parent.tools),
      io: { loadMessages: async () => [], saveMessages: async () => undefined },
      awaitFrontendResult: async () => ({ kind: "cancelled" }),
      hooks: await selectRunHooks({ runId: parent.id, conversationId, agentId: "root", runKind: "chat", signal: parent.abort.signal }),
      maxSteps: 4,
      toolTimeoutMs: 300,
    },
    { userMessage: { content: "go" } },
  );
  runManager().finish(parent, result.reason);

  expect(result.reason).toBe("completed");
  const toolResult = events.find((e): e is Extract<RunEventInput, { type: "tool_result" }> => e.type === "tool_result");
  expect(toolResult?.result).toBe("prepared and done");
  const progress = events
    .filter((e): e is Extract<RunEventInput, { type: "tool_progress" }> => e.type === "tool_progress")
    .map((e) => e.event as { type?: string; set?: string; text?: string })
    .filter((e) => e.type === "turn_preparing");
  expect(progress[0]).toEqual({ type: "turn_preparing", set: `${ITEM}:turn` });
  expect(progress.at(-1)).toEqual({ type: "turn_preparing", set: `${ITEM}:turn`, text: "step 10 of 10" });
});
