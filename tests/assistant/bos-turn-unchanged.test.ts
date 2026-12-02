// 060's STOP-AND-REPORT GATE: with no item in the picture, BOS sends exactly
// what it sent before (SC-002; design §8 row 21).
//
//   npm run test:unit -- tests/assistant/bos-turn-unchanged.test.ts
//
// 060 touches every model turn BOS makes. The system prompt became blocks and
// a provider call; compaction became a provider call; injections, a record and
// a sampling filter were added to the path; and the turn now runs through a
// sequencer. Every one of those is meant to be INERT when nothing is
// registered — "BOS's own composition is the default implementation of the
// contract", not a different path beside it.
//
// If this file fails, 060 changed what BOS sends to the model on every run in
// the product. **Stop and report rather than adjusting an expectation here**:
// the expectation is the point, and the only safe way to change it is to have
// decided to.
//
// It asserts against the WIRE — what a local stub server actually received —
// because that is the only witness downstream of every layer this spec
// touched.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";
import { composeInstructions } from "../../src/lib/agent/instructions";
import { selectRunHooks } from "../../src/lib/assistant/run-hooks";
import { RUN_KINDS } from "../../src/lib/assistant/hooks";
import { NEVER_ABORTS } from "./_scoped-hooks";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let seq = 0;

test.beforeEach(async () => {
  env = useTestDataDir("bos-turn-unchanged");
  stub = await startModelStub(() => ({ text: ["done"] }));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** The fields a request carries beyond the conversation itself. A turn with no
 *  item registered must name NONE of them. */
const SAMPLING_FIELDS = ["temperature", "top_p", "top_k", "seed", "stop", "repeat_penalty", "repetition_penalty"];

test("a BOS chat turn sends the same body it always did", async () => {
  const agent = await createSubAgent({ name: uid("Gate"), description: "fixture", systemPrompt: "Be brief.", tools: [] });
  const { run } = await startAssistantRun({ conversationId: "c-gate-chat", agentId: agent.id, message: "hello" });
  await run.done;

  const body = stub.requests[0].body as Record<string, unknown>;
  const messages = body.messages as { role: string; content: unknown }[];

  // The system prompt is BOS's composition, unchanged — compared against
  // `composeInstructions` itself, which tests/agent/instruction-blocks-identical
  // separately proves is byte-identical to the pre-060 algorithm.
  expect(messages[0].role).toBe("system");
  expect(messages[0].content).toBe(await composeInstructions(agent.id));

  // The user's message, and nothing between it and the system prompt: no
  // injection, no delimited block, no extra turn.
  expect(messages).toHaveLength(2);
  expect(messages[1]).toMatchObject({ role: "user", content: "hello" });

  // No sampling field is sent when nobody asked for one. A default that
  // "seemed sensible" here would change every local server's output.
  for (const field of SAMPLING_FIELDS) expect(body[field], `${field} appeared from nowhere`).toBeUndefined();
});

test("a delegation's turn is unchanged too", async () => {
  // The run kinds differ in which hook sets apply, and 060 added sets. A
  // delegation that started receiving BOS's chat hooks would be a scope leak
  // that only shows up as a strange reply.
  const agent = await createSubAgent({ name: uid("Delegate"), description: "fixture", systemPrompt: "Answer once.", tools: [] });
  await runSubAgent(agent, "do the thing");

  const body = stub.requests[0].body as Record<string, unknown>;
  const messages = body.messages as { role: string; content: unknown }[];
  expect(messages[0].content).toBe(await composeInstructions(agent.id));
  expect(messages).toHaveLength(2);
  for (const field of SAMPLING_FIELDS) expect(body[field], `${field} appeared from nowhere`).toBeUndefined();
});

test("no run kind gained a provider it did not have", async () => {
  // The three provider hooks decide what the model receives. Exactly one is
  // registered by BOS — the compactor, as a DEFAULT — and nothing else may
  // appear without someone having decided to register it.
  for (const runKind of RUN_KINDS) {
    const scoped = await selectRunHooks({ runId: "r1", conversationId: "c-gate-scopes", agentId: "a1", runKind, signal: NEVER_ABORTS });
    const providers = scoped.sets.flatMap((s) =>
      (["composeSystemPrompt", "runOptions", "compact"] as const)
        .filter((h) => s.hooks[h])
        .map((h) => `${s.id}:${h}${s.defaults?.includes(h) ? " (default)" : ""}`),
    );
    expect(providers, runKind).toEqual(["bos-compactor:compact (default)"]);
  }
});

test("the turn's own steps are the only thing the pipeline added", async () => {
  // A sequencer that silently skipped a step would be worse than none: the
  // code would read as ordered and not be. Proved against a real turn in
  // tests/assistant/turn-pipeline-order.test.ts; asserted here as part of the
  // gate because it is a claim about every run in the product.
  const agent = await createSubAgent({ name: uid("Steps"), description: "fixture", systemPrompt: "x", tools: [] });
  const { run } = await startAssistantRun({ conversationId: "c-gate-steps", agentId: agent.id, message: "hi" });
  await run.done;

  // Exactly ONE request for a one-turn reply. The sequencer, the record and
  // the compactor call are all in-process; none of them may become a second
  // round trip.
  expect(stub.requests).toHaveLength(1);
});
