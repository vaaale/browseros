// Sampling: only what the provider accepts, under its own wire names, and
// nothing dropped in silence (060 FR-016 – FR-019, SC-005; design §3.6, §8
// rows 14, 15, 16).
//
//   npm run test:unit -- tests/agent/sampling-capability.test.ts
//
// A run could not ask for a temperature at all: BOS sent the provider's
// default on every call. The role-play item needs one per character, which is
// the shallow reason; the deep one is that the question "does this provider
// take `top_k`?" was answerable only by reading three converters, and they
// would have drifted the first time one of them learned something.
//
// Wire names are DATA, not a convention. The same concept is `max_tokens` on
// one server and `max_completion_tokens` on another; repetition penalty is
// `repeat_penalty` on llama.cpp and `repetition_penalty` on vLLM. Any scheme
// that derived the wire name from BOS's name would be wrong on half the
// servers BOS is actually pointed at.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubApi } from "./_model-stub";
import { callModel } from "../../src/lib/agent/model-call";
import type { ModelRequestRecord, TurnRecorder } from "../../src/lib/agent/model-call/record";
import {
  SAMPLING_CAPABILITY,
  SAMPLING_PARAMETERS,
  applySampling,
  resolveSampling,
  type Sampling,
} from "../../src/lib/agent/sampling";
import { PROVIDERS, type ProviderType } from "../../src/lib/agent/provider-meta";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { selectRunHooks } from "../../src/lib/assistant/run-hooks";
import { NEVER_ABORTS } from "../assistant/_scoped-hooks";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("sampling-capability");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

// ── row 14: the merge ───────────────────────────────────────────────────────

test("the run body wins PER PARAMETER, not as a whole object", () => {
  // The point of FR-016a. Replacing the whole object would make "the
  // character's temperature, this run's seed" inexpressible, and an item that
  // set defaults would silently lose them the moment a run named anything.
  const merged = resolveSampling({ temperature: 0.2, topP: 0.9, topK: 40 }, { temperature: 1.1, seed: 7 });

  expect(merged).toMatchObject({ temperature: 1.1, topP: 0.9, topK: 40, seed: 7 });
});

test("a key the run body does not name leaves the hook's value alone", () => {
  // `{...a, ...b}` would let a present-but-undefined key erase a default,
  // which is a different thing from the run asking to unset it.
  const merged = resolveSampling({ temperature: 0.2 }, { temperature: undefined, seed: 1 });
  expect(merged?.temperature).toBe(0.2);
});

test("extended parameters merge per key too", () => {
  const merged = resolveSampling(
    { extended: { repeat_penalty: 1.1, mirostat: 2 } },
    { extended: { repeat_penalty: 1.3 } },
  );
  expect(merged?.extended).toEqual({ repeat_penalty: 1.3, mirostat: 2 });
});

test("neither side is nothing at all", () => {
  expect(resolveSampling(undefined, undefined)).toBeUndefined();
  expect(resolveSampling({ temperature: 0.5 }, undefined)).toMatchObject({ temperature: 0.5 });
  expect(resolveSampling(undefined, { temperature: 0.5 })).toMatchObject({ temperature: 0.5 });
});

// ── row 15: the filter ──────────────────────────────────────────────────────

test("only accepted parameters survive, under that type's wire name", () => {
  const all: Sampling = { temperature: 0.7, topP: 0.9, topK: 40, seed: 3, stop: ["END"] };

  const anthropic = applySampling(all, SAMPLING_CAPABILITY.anthropic);
  expect(anthropic.body).toEqual({ temperature: 0.7, top_p: 0.9, top_k: 40, stop_sequences: ["END"] });
  expect(anthropic.dropped, "Anthropic takes no seed").toEqual(["seed"]);

  const openai = applySampling(all, SAMPLING_CAPABILITY.openai);
  expect(openai.body).toEqual({ temperature: 0.7, top_p: 0.9, seed: 3, stop: ["END"] });
  expect(openai.dropped).toEqual(["topK"]);
});

test("a type that accepts nothing drops everything, and says so", () => {
  // The Codex endpoint takes neither temperature nor top_p. Silently sending
  // them is how a working provider starts refusing every request.
  const out = applySampling({ temperature: 0.7, topP: 0.9 }, SAMPLING_CAPABILITY["openai-codex"]);
  expect(out.body).toEqual({});
  expect(out.dropped).toEqual(["topP", "temperature"].sort());
});

test("SC-005: nothing is ever dropped in silence", () => {
  // The property, over every parameter and every provider type: a parameter
  // that was asked for either reaches the body or is named in `dropped`.
  // Never neither — which is the only outcome a user cannot debug.
  const asked: Sampling = Object.fromEntries(SAMPLING_PARAMETERS.map((p) => [p, p === "stop" ? ["X"] : 1]));

  for (const type of Object.keys(SAMPLING_CAPABILITY) as ProviderType[]) {
    const capability = SAMPLING_CAPABILITY[type];
    const { body, dropped } = applySampling(asked, capability);
    for (const parameter of SAMPLING_PARAMETERS) {
      const wire = capability[parameter];
      const sent = wire !== undefined && wire in body;
      expect(sent !== dropped.includes(parameter), `${type}/${parameter}: sent=${sent} dropped=${dropped.includes(parameter)}`).toBe(true);
    }
  }
});

test("every provider type has an entry — adding one forces the question", () => {
  expect(Object.keys(SAMPLING_CAPABILITY).sort()).toEqual(Object.keys(PROVIDERS).sort());
});

test("no capability maps two parameters to one wire name", () => {
  // They would silently overwrite each other in the body, and the loser would
  // not even appear in `dropped`.
  for (const [type, capability] of Object.entries(SAMPLING_CAPABILITY)) {
    const wires = SAMPLING_PARAMETERS.map((p) => capability[p]).filter(Boolean);
    expect(new Set(wires).size, `${type} reuses a wire name`).toBe(wires.length);
  }
});

// ── row 16: declared extended parameters ────────────────────────────────────

test("an extended parameter is sent under its DECLARED name", () => {
  // BOS has no name for `repeat_penalty`; the user declared it, so it goes
  // through as given. Deriving it from anything would be guessing.
  const out = applySampling({ extended: { repeat_penalty: 1.15 } }, SAMPLING_CAPABILITY["openai-compatible"]);
  expect(out.body).toEqual({ repeat_penalty: 1.15 });
  expect(out.dropped).toEqual([]);
});

test("a provider type that did not opt in drops extended parameters, and reports them", () => {
  // Only the openai-compatible type, where the user is the one who knows what
  // is behind the base URL. Sending an unknown field to OpenAI or Anthropic is
  // a rejected request.
  for (const type of ["anthropic", "openai", "openai-responses"] as ProviderType[]) {
    const out = applySampling({ extended: { repeat_penalty: 1.15 } }, SAMPLING_CAPABILITY[type]);
    expect(out.body, type).toEqual({});
    expect(out.dropped, type).toEqual(["repeat_penalty"]);
  }
});

// ── through the real call, to the real wire ─────────────────────────────────

const WIRE: { provider: ProviderType; api: StubApi; expected: Record<string, unknown>; dropped: string[] }[] = [
  { provider: "anthropic", api: "anthropic-messages", expected: { temperature: 0.3, top_k: 40 }, dropped: ["seed"] },
  { provider: "openai-compatible", api: "chat-completions", expected: { temperature: 0.3 }, dropped: ["seed", "topK"] },
  { provider: "openai-responses", api: "responses", expected: { temperature: 0.3 }, dropped: ["seed", "topK"] },
];

for (const { provider, api, expected, dropped } of WIRE) {
  test(`${provider}: the parameters reach the wire, and the dropped ones reach the record`, async () => {
    stub = await startModelStub([{ text: ["ok"] }]);
    writeProvider(env.dir, { provider, baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const records: ModelRequestRecord[] = [];
    const recorder: TurnRecorder = { request: async (r) => void records.push(r), response: async () => {} };

    await callModel({
      messages: [{ id: "u1", role: "user", content: "hi" }],
      sampling: { temperature: 0.3, topK: 40, seed: 9 },
      recorder,
    });

    // On the wire, under this provider's own names.
    const onWire = stub.requests[0].body;
    for (const [key, value] of Object.entries(expected)) expect(onWire[key], `${key} on the wire`).toBe(value);
    expect(onWire.seed, "a parameter this provider does not take must not be sent").toBeUndefined();

    // And the record says what was dropped, so a user can see why their
    // setting had no effect (FR-019).
    expect(records[0].dropped).toEqual(dropped.sort());
  });
}

test("no sampling at all sends no sampling fields, and drops nothing", async () => {
  // The default path — every run today — must not move.
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const records: ModelRequestRecord[] = [];

  await callModel({
    messages: [{ id: "u1", role: "user", content: "hi" }],
    recorder: { request: async (r) => void records.push(r), response: async () => {} },
  });

  const onWire = stub.requests[0].body;
  expect(onWire.temperature).toBeUndefined();
  expect(onWire.top_p).toBeUndefined();
  expect(records[0].dropped).toEqual([]);
});

// ── the whole path: a hook's defaults, a run's overrides, one wire ──────────

test("row 14, end to end: a runOptions provider's defaults, overridden per parameter", async () => {
  // The merge is proved here through the real loop and the real wire, not
  // just over `resolveSampling`: the precedence has to survive being carried
  // through the run, the turn and a converter, and the unit test above cannot
  // see any of that.
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });

  const hooks = [
    {
      id: "role-play:turn",
      limitMs: 10_000,
      hooks: { runOptions: async () => ({ sampling: { temperature: 0.2, topK: 40 } }) },
    },
  ];

  const { run } = await startAssistantRun({
    conversationId: "c-sampling-merge",
    agentId: (await createSubAgent({ name: "Sampler", description: "fixture", systemPrompt: "x", tools: [] })).id,
    message: "hi",
    hooks,
    // The run names only the temperature.
    sampling: { temperature: 0.9 },
  });
  await run.done;

  const onWire = stub.requests[0].body;
  expect(onWire.temperature, "the RUN's value wins").toBe(0.9);
  expect(onWire.top_k, "the hook's value stands for what the run did not name").toBe(40);
});

for (const { provider, api, wire } of [
  { provider: "anthropic", api: "anthropic", wire: "max_tokens" },
  { provider: "openai-compatible", api: "openai", wire: "max_tokens" },
] as const) {
  test(`${provider}: a runOptions maxOutputTokens caps the reply, below the provider's budget`, async () => {
    // A role-play item's "maximum reply length" (FR-078) is a property of its
    // runs, not of the provider: the provider's budget stays the ceiling for
    // everything else BOS does with it.
    stub = await startModelStub([{ text: ["ok"] }]);
    writeProvider(env.dir, { provider, baseUrl: api === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const { run } = await startAssistantRun({
      conversationId: `c-max-${provider}`,
      agentId: (await createSubAgent({ name: "Capped", description: "fixture", systemPrompt: "x", tools: [] })).id,
      message: "hi",
      hooks: [{ id: "role-play:turn", limitMs: 10_000, hooks: { runOptions: async () => ({ maxOutputTokens: 300 }) } }],
    });
    await run.done;
    expect(stub.requests[0].body[wire]).toBe(300);
  });
}

test("a runOptions maxOutputTokens above the provider's budget does not raise it", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 1024 });
  const { run } = await startAssistantRun({
    conversationId: "c-max-ceiling",
    agentId: (await createSubAgent({ name: "Ceiling", description: "fixture", systemPrompt: "x", tools: [] })).id,
    message: "hi",
    hooks: [{ id: "role-play:turn", limitMs: 10_000, hooks: { runOptions: async () => ({ maxOutputTokens: 9000 }) } }],
  });
  await run.done;
  expect(stub.requests[0].body.max_tokens).toBe(1024);
});

test("two sets naming runOptions is a conflict, like two prompt providers", async () => {
  // It is a provider: "whose temperature?" has no answer, so the question is
  // refused rather than settled by registration order.
  const set = (id: string) => ({ id, limitMs: 10_000, hooks: { runOptions: async () => ({ sampling: { temperature: 0.1 } }) } });
  const err = await selectRunHooks({
    runId: "r1",
    conversationId: "c-sampling-conflict",
    agentId: "a1",
    runKind: "chat" as const,
    perRun: [set("one"), set("two")],
    signal: NEVER_ABORTS,
  }).catch((e: Error) => e);

  expect((err as Error).message).toContain("runOptions");
  expect((err as Error).message).toContain("one");
  expect((err as Error).message).toContain("two");
});
