// The order of a model turn is the contract (060 FR-001, SC-007; design §3.0,
// §8 row 1).
//
//   npm run test:unit -- tests/assistant/turn-pipeline-order.test.ts
//
// Seven concerns act on one thing — how a run's system prompt and each turn's
// request are built — and the order between them is not incidental:
//
//   - injections are COMPUTED before compaction so their size is reserved, and
//     INSERTED after it so compaction cannot drop them. Either step alone makes
//     the budget wrong or the injection compactable;
//   - the request record must be of the body that was actually sent, so it
//     comes after provider conversion and before the stream;
//   - cue replay is filtered before anything reads the transcript, or a
//     suppressed cue reaches the model anyway.
//
// Nine statements in sequence encode that order where nothing can check it.
//
// The steps do not live in one function and could not: the loop owns the
// transcript, the cue replay and the injection COMPUTATION; model-turn.ts owns
// compaction and the injection INSERTION; the converters own the provider body,
// the record and the stream. So the turn carries a SEQUENCER through all three,
// and a step taken out of place is refused where it happens.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import {
  TURN_STEPS,
  TurnPipelineIncompleteError,
  TurnPipelineOrderError,
  beginTurn,
  type TurnStep,
} from "../../src/lib/assistant/turn/pipeline";

/** Run a whole turn's steps in the given order, recording what actually ran. */
async function runSteps(names: readonly string[], log: string[] = []) {
  const turn = beginTurn();
  for (const name of names) await turn.step(name as TurnStep, async () => void log.push(name));
  return turn;
}

test("the steps are in THE order", () => {
  expect([...TURN_STEPS]).toEqual([
    "transcript",
    "cue-replay",
    "injections-computed",
    "compaction",
    "injections-inserted",
    "provider-conversion",
    "record-request",
    "stream",
    "record-response",
  ]);
});

test("injections are computed BEFORE compaction and inserted AFTER it", () => {
  // Spelled out separately from the list above, because this is the pair with
  // no alternative: one point for both makes either the budget wrong or the
  // injection compactable (design ADR-4).
  const at = (s: string) => TURN_STEPS.indexOf(s as (typeof TURN_STEPS)[number]);
  expect(at("injections-computed")).toBeLessThan(at("compaction"));
  expect(at("compaction")).toBeLessThan(at("injections-inserted"));
});

test("the record is of what was sent: after conversion, before the stream", () => {
  const at = (s: string) => TURN_STEPS.indexOf(s as (typeof TURN_STEPS)[number]);
  expect(at("provider-conversion")).toBeLessThan(at("record-request"));
  expect(at("record-request")).toBeLessThan(at("stream"));
  expect(at("stream")).toBeLessThan(at("record-response"));
});


test("a turn runs its steps in that order", async () => {
  const log: string[] = [];
  const turn = await runSteps(TURN_STEPS, log);
  expect(log).toEqual([...TURN_STEPS]);
  turn.assertComplete();
});

test("EXCHANGING ANY TWO STEPS IS REFUSED", async () => {
  // The real assertion: not "the list reads correctly" — which a reordering
  // would simply rewrite — but that every adjacent swap is rejected at the
  // moment it happens.
  for (let i = 0; i < TURN_STEPS.length - 1; i++) {
    const swapped = [...TURN_STEPS];
    [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
    await expect(runSteps(swapped), `swapping ${swapped[i]} and ${swapped[i + 1]}`).rejects.toThrow(TurnPipelineOrderError);
  }
});

test("a SKIPPED step is refused where it is skipped", async () => {
  await expect(runSteps(TURN_STEPS.filter((s) => s !== "compaction"))).rejects.toThrow(TurnPipelineOrderError);
});

test("a turn that stops early is refused", async () => {
  // Silence would be the dangerous answer: a turn that never reached the
  // record looks exactly like a turn with no observers.
  const turn = await runSteps(TURN_STEPS.slice(0, -1));
  expect(() => turn.assertComplete()).toThrow(TurnPipelineIncompleteError);
});

test("the refusal names what it expected and what it got", async () => {
  const err = await runSteps(["cue-replay"]).catch((e: Error) => e);
  expect((err as Error).message).toContain("cue-replay");
  expect((err as Error).message).toContain("transcript");
});

test("a CONTINUATION may rerun the attempt, and only the attempt", async () => {
  // A reply cut at the output budget is continued by a second request (spec
  // 056), so everything from the conversion onwards runs again — same
  // transcript, same compaction, same injections. Allowing the sequence to
  // restart there is what makes that expressible without loosening the rest.
  const attempt = TURN_STEPS.slice(TURN_STEPS.indexOf("provider-conversion"));
  const log: string[] = [];
  const turn = await runSteps([...TURN_STEPS, ...attempt], log);
  expect(log.filter((s) => s === "stream")).toHaveLength(2);
  turn.assertComplete();

  // But a continuation cannot quietly re-compact, or re-ask for injections.
  await expect(runSteps([...TURN_STEPS, "compaction"])).rejects.toThrow(TurnPipelineOrderError);
});

// ── the PRODUCT runs through it ─────────────────────────────────────────────

test("a real chat turn runs every step, in order", async () => {
  // Without this, everything above is the list agreeing with itself: TURN_STEPS
  // would document an order rather than enforce one, and the three layers
  // would each be ordered only by good intentions (060 T022a).
  //
  // So: a real run, through the real loop, model-turn and converter, against a
  // local model stub — and the steps it actually took.
  const { useTestDataDir } = await import("../services/_test-env");
  const { startModelStub, writeProvider } = await import("../agent/_model-stub");
  const { startAssistantRun } = await import("../../src/lib/assistant/start-run");
  const { createSubAgent } = await import("../../src/lib/agent/subagents/store");
  const { _setTurnStepObserverForTests } = await import("../../src/lib/assistant/turn/pipeline");

  const env = useTestDataDir("turn-pipeline-real");
  const stub = await startModelStub([{ text: ["done"] }]);
  const turns: TurnStep[][] = [];
  _setTurnStepObserverForTests((ran) => turns.push([...ran]));
  try {
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
    const agent = await createSubAgent({ name: "Pipeline probe", description: "fixture", systemPrompt: "x", tools: [] });
    const { run } = await startAssistantRun({ conversationId: "c-pipeline-real", agentId: agent.id, message: "hi" });
    await run.done;

    expect(turns, "no turn reported its steps — the loop is not using the sequencer").not.toEqual([]);
    expect(turns[0], "a real turn skipped a step or took one out of order").toEqual([...TURN_STEPS]);
  } finally {
    _setTurnStepObserverForTests(undefined);
    await stub.close();
    await env.cleanup();
  }
});
