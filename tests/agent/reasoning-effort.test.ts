// Reasoning effort: one vocabulary, four levels, and whatever each provider
// actually calls it (065-reasoning-effort-control FR-001 – FR-011).
//
//   npm run test:unit -- tests/agent/reasoning-effort.test.ts
//
// BOS could not ask a model to think harder. Every provider spells the
// request differently — Anthropic takes a `thinking` block plus
// `output_config.effort`, Chat Completions takes `reasoning_effort`, the
// Responses API nests it under `reasoning` — so the wire shape is DATA, in
// one table, for exactly the reason the sampling table is (060 FR-017):
// three converters each deciding it would have drifted the first time one of
// them learned something.
//
// The sharp edge this guards is Anthropic's: extended thinking and the
// sampling dials are mutually exclusive there. A request carrying both is
// refused outright, so turning reasoning on has to DROP temperature/top_p/
// top_k — and say so, through the same `dropped` channel sampling already
// reports on. Dropping them in silence is how a user's temperature setting
// becomes a mystery.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubApi } from "./_model-stub";
import { callModel } from "../../src/lib/agent/model-call";
import type { ModelRequestRecord, TurnRecorder } from "../../src/lib/agent/model-call/record";
import {
  REASONING_CAPABILITY,
  REASONING_EFFORTS,
  applyReasoning,
  isReasoningEffort,
  resolveReasoningEffort,
  type ReasoningEffort,
} from "../../src/lib/agent/reasoning";
import { SAMPLING_CAPABILITY, applySampling } from "../../src/lib/agent/sampling";
import { getProviderConfig, getProviderConfigView, updateProviderConfig } from "../../src/lib/agent/provider";
import { PROVIDERS, type ProviderType } from "../../src/lib/agent/provider-meta";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("reasoning-effort");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

// ── the vocabulary ──────────────────────────────────────────────────────────

test("four levels, and nothing else is one", () => {
  expect([...REASONING_EFFORTS]).toEqual(["none", "low", "medium", "high"]);
  for (const level of REASONING_EFFORTS) expect(isReasoningEffort(level)).toBe(true);
  for (const not of ["None", "max", "", "1", null, undefined, 3, {}]) expect(isReasoningEffort(not)).toBe(false);
});

test("every provider type has a capability entry — adding one forces the question", () => {
  expect(Object.keys(REASONING_CAPABILITY).sort()).toEqual(Object.keys(PROVIDERS).sort());
});

// ── the table ───────────────────────────────────────────────────────────────

test("each provider type is asked in its own words", () => {
  expect(applyReasoning("high", REASONING_CAPABILITY.anthropic).body).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  expect(applyReasoning("low", REASONING_CAPABILITY.openai).body).toEqual({ reasoning_effort: "low" });
  expect(applyReasoning("medium", REASONING_CAPABILITY["openai-codex"]).body).toEqual({ reasoning_effort: "medium" });
  expect(applyReasoning("medium", REASONING_CAPABILITY["openai-compatible"]).body).toEqual({ reasoning_effort: "medium" });
  expect(applyReasoning("high", REASONING_CAPABILITY["openai-responses"]).body).toEqual({ reasoning: { effort: "high" } });
});

test('"none" and "unset" both send nothing at all', () => {
  // The default path — every call BOS makes today — must not move. "none" is
  // "do not ask this model for extended reasoning", which is a request for the
  // body BOS has always sent, not a new field saying no.
  for (const type of Object.keys(REASONING_CAPABILITY) as ProviderType[]) {
    expect(applyReasoning("none", REASONING_CAPABILITY[type]).body, type).toEqual({});
    expect(applyReasoning(undefined, REASONING_CAPABILITY[type]).body, type).toEqual({});
    expect(applyReasoning("none", REASONING_CAPABILITY[type]).excluded, type).toEqual([]);
  }
});

test("a provider with no reasoning control sends nothing, whatever the level", () => {
  // FR-011's branch: `wire: null` is what the Settings UI reads to say "not
  // applicable" instead of offering a selector that does nothing.
  const none = { wire: null } as const;
  for (const level of REASONING_EFFORTS) expect(applyReasoning(level, none).body, level).toEqual({});
});

// ── Anthropic's exclusion ───────────────────────────────────────────────────

test("Anthropic: reasoning on means the sampling dials come off, by name", () => {
  // Not a preference — a 400. `temperature`/`top_p`/`top_k` alongside extended
  // thinking is a refused request on every current Claude model.
  const applied = applyReasoning("high", REASONING_CAPABILITY.anthropic);
  expect(applied.excluded.slice().sort()).toEqual(["topK", "topP", "temperature"].sort());

  const sampling = applySampling({ temperature: 0.7, topP: 0.9, topK: 40, stop: ["END"] }, SAMPLING_CAPABILITY.anthropic, applied.excluded);
  expect(sampling.body, "only what survives the exclusion").toEqual({ stop_sequences: ["END"] });
  expect(sampling.dropped, "and the rest are REPORTED, not vanished").toEqual(["topK", "topP", "temperature"].sort());
});

test("an OpenAI-family provider keeps its sampling while reasoning", () => {
  const applied = applyReasoning("high", REASONING_CAPABILITY.openai);
  expect(applied.excluded).toEqual([]);
  expect(applySampling({ temperature: 0.7 }, SAMPLING_CAPABILITY.openai, applied.excluded).body).toEqual({ temperature: 0.7 });
});

test("an excluded parameter the provider never took is reported once", () => {
  // `topK` is already dropped by the openai table. Excluding it too must not
  // produce it twice in `dropped` — an observer counts names, not entries.
  const sampling = applySampling({ topK: 40 }, SAMPLING_CAPABILITY.openai, ["topK"]);
  expect(sampling.dropped).toEqual(["topK"]);
});

// ── precedence ──────────────────────────────────────────────────────────────

test("the conversation's override beats the provider default; absence falls through", () => {
  expect(resolveReasoningEffort("medium", "high")).toBe("high");
  expect(resolveReasoningEffort("medium", undefined), "no override = follow the default, whatever it is now").toBe("medium");
  expect(resolveReasoningEffort(undefined, "low")).toBe("low");
  expect(resolveReasoningEffort(undefined, undefined)).toBeUndefined();
  expect(resolveReasoningEffort("high", "none"), '"none" is a real choice, not an absence').toBe("none");
});

// ── persistence (FR-002) ────────────────────────────────────────────────────

test("the provider default persists, and survives a provider switch", async () => {
  await updateProviderConfig({ provider: "anthropic", model: "claude-sonnet-4-6", reasoningEffort: "high" });
  expect((await getProviderConfig()).reasoningEffort).toBe("high");
  expect((await getProviderConfigView()).reasoningEffort).toBe("high");

  // Clarify: the setting lives at the ProviderConfig level and is global —
  // switching to a provider that may not support it preserves the value.
  await updateProviderConfig({ provider: "openai-compatible" });
  expect((await getProviderConfig()).reasoningEffort).toBe("high");
});

test("null clears it; a value no code wrote is refused by name", async () => {
  await updateProviderConfig({ provider: "anthropic", model: "m", reasoningEffort: "low" });
  await updateProviderConfig({ reasoningEffort: null });
  expect((await getProviderConfig()).reasoningEffort).toBeUndefined();
  expect((await getProviderConfigView()).reasoningEffort).toBeUndefined();

  // Read as "unset", a typo would silently become "no extended reasoning"
  // while the Settings form kept showing the level the user picked.
  const err = await updateProviderConfig({ reasoningEffort: "maximum" as unknown as ReasoningEffort }).catch((e: Error) => e);
  expect((err as Error).message).toContain("reasoningEffort");
});

// ── through the real call, to the real wire ─────────────────────────────────

const WIRE: { provider: ProviderType; api: StubApi; expected: Record<string, unknown> }[] = [
  { provider: "anthropic", api: "anthropic-messages", expected: { thinking: { type: "adaptive" }, output_config: { effort: "high" } } },
  { provider: "openai-compatible", api: "chat-completions", expected: { reasoning_effort: "high" } },
  { provider: "openai-responses", api: "responses", expected: { reasoning: { effort: "high" } } },
];

for (const { provider, api, expected } of WIRE) {
  test(`${provider}: the provider default reaches the wire`, async () => {
    stub = await startModelStub([{ text: ["ok"] }]);
    writeProvider(env.dir, {
      provider,
      baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
      maxTokens: 4096,
      reasoningEffort: "high",
    });

    await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }] });

    const onWire = stub.requests[0].body;
    for (const [key, value] of Object.entries(expected)) expect(onWire[key], `${key} on the wire`).toEqual(value);
  });
}

test("the call's own effort beats the provider default, per call", async () => {
  stub = await startModelStub([{ text: ["ok"] }, { text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, reasoningEffort: "medium" });

  await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], reasoningEffort: "high" });
  expect(stub.requests[0].body.reasoning_effort).toBe("high");

  // And a call that names nothing still gets the default — the override is
  // per call, it does not latch.
  await callModel({ messages: [{ id: "u2", role: "user", content: "hi" }] });
  expect(stub.requests[1].body.reasoning_effort).toBe("medium");
});

test('a call that asks for "none" sends no reasoning field, default or not', async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, reasoningEffort: "high" });

  await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], reasoningEffort: "none" });
  expect(stub.requests[0].body.reasoning_effort).toBeUndefined();
});

test("no reasoning configured sends no reasoning field — today's body, unchanged", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });

  await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }] });

  const onWire = stub.requests[0].body;
  expect(onWire.thinking).toBeUndefined();
  expect(onWire.output_config).toBeUndefined();
});

test("Anthropic end to end: the temperature comes off the wire and lands in the record", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096, reasoningEffort: "medium" });
  const records: ModelRequestRecord[] = [];
  const recorder: TurnRecorder = { request: async (r) => void records.push(r), response: async () => {} };

  await callModel({
    messages: [{ id: "u1", role: "user", content: "hi" }],
    sampling: { temperature: 0.3, topK: 40 },
    recorder,
  });

  const onWire = stub.requests[0].body;
  expect(onWire.thinking).toEqual({ type: "adaptive" });
  expect(onWire.temperature, "sending it would be a 400").toBeUndefined();
  expect(onWire.top_k).toBeUndefined();
  expect(records[0].dropped, "named, so the user can see WHY their temperature had no effect").toEqual(["topK", "temperature"].sort());
});
