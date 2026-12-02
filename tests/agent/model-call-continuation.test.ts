// A reply that stops at the output budget in its text is continued from where
// it stopped — an assistant prefill of the reply so far — up to the provider's
// setting (spec 056 FR-011, FR-013, FR-015, FR-018, SC-007; design §3.5, §8
// rows 10 and 20).
//
//   npm run test:unit -- tests/agent/model-call-continuation.test.ts
//
// complete() returned whatever the first request produced: a reply cut at the
// budget came back truncated, as if it were the answer, and nothing asked the
// model to go on. The stub here behaves like a model given a prefill: each
// continuation's text starts where the trimmed prefill ended.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { complete } from "../../src/lib/agent/llm";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-continuation");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

const STORY = [
  { text: ["Once ", "upon "], stop: "length" as const },
  { text: [" a time "], stop: "length" as const },
  { text: [" there was a fox."] },
];

test("Chat Completions: a reply stopped at the budget twice comes back whole, from three streamed requests", async () => {
  stub = await startModelStub(STORY);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 8 });
  expect(await complete({ prompt: "tell a story" })).toBe("Once upon a time there was a fox.");

  expect(stub.requests.map((r) => r.streamed)).toEqual([true, true, true]);
  const lastMessage = (i: number) => (stub.requests[i].body.messages as { role: string; content: unknown }[]).at(-1);
  expect(lastMessage(1)).toEqual({ role: "assistant", content: "Once upon" });
  expect(lastMessage(2)).toEqual({ role: "assistant", content: "Once upon a time" });
});

// ── The core (callModel), per API ───────────────────────────────────────────

import { callModel } from "../../src/lib/agent/model-call";
import { runToolLoop } from "../../src/lib/agent/llm";
import { logger } from "../../src/lib/logging/server-logger";

async function withLogs<T>(fn: () => Promise<T>): Promise<{ value: T; msgs: string[] }> {
  const msgs: string[] = [];
  const svc = logger();
  const originalLog = svc.log.bind(svc);
  svc.log = (input) => void (input.component === "agent.model-call" && msgs.push(input.msg));
  try {
    return { value: await fn(), msgs };
  } finally {
    svc.log = originalLog;
  }
}

const userTurn = [{ id: "u1", role: "user" as const, content: "tell a story" }];

test("Anthropic: the continuation prefill is the reply so far as a trimmed text block, and the joins have no doubled space", async () => {
  stub = await startModelStub(STORY);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 8 });
  const shown: string[] = [];
  const { value, msgs } = await withLogs(() => callModel({ messages: userTurn, onDelta: (d) => d.kind === "text" && shown.push(d.delta) }));
  expect(value.text).toBe("Once upon a time there was a fox.");
  expect(shown.join(""), "what a viewer saw is exactly the returned text").toBe(value.text);
  expect(value.continuations).toBe(2);
  const lastMessage = (i: number) => (stub.requests[i].body.messages as { role: string; content: unknown }[]).at(-1);
  expect(lastMessage(1)).toEqual({ role: "assistant", content: [{ type: "text", text: "Once upon" }] });
  expect(lastMessage(2)).toEqual({ role: "assistant", content: [{ type: "text", text: "Once upon a time" }] });
  expect(msgs.filter((m) => m === "reply continued")).toHaveLength(2);
});

for (const [provider, api] of [["anthropic", "anthropic-messages"], ["openai-compatible", "chat-completions"]] as const) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: continueFrom sends the reply so far, the deltas carry only the new text, the result is whole`, async () => {
    stub = await startModelStub([{ text: [" 4, 5."] }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 64 });
    const shown: string[] = [];
    const result = await callModel({ messages: userTurn, continueFrom: "1, 2, 3, ", onDelta: (d) => d.kind === "text" && shown.push(d.delta) });
    expect(result.text).toBe("1, 2, 3, 4, 5.");
    expect(shown.join("")).toBe(" 4, 5.");
    const last = (stub.requests[0].body.messages as { role: string; content: unknown }[]).at(-1);
    expect(last?.role).toBe("assistant");
    expect(JSON.stringify(last?.content)).toContain("1, 2, 3,");
    expect(JSON.stringify(last?.content)).not.toContain("1, 2, 3, \"");
  });

  test(`${provider}: still unfinished after 3 continuations fails naming it`, async () => {
    stub = await startModelStub([{ text: ["more"], stop: "length" }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(/still unfinished after 3 continuations of 8 tokens/);
  });

  test(`${provider}: with continuations off, a budget stop fails naming the setting`, async () => {
    stub = await startModelStub([{ text: ["more"], stop: "length" }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8, maxContinuations: 0 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(/continuing a cut-off reply is off for this provider/);
    expect(stub.requests).toHaveLength(1);
  });

  test(`${provider}: a cut inside the reasoning cannot be continued`, async () => {
    stub = await startModelStub([{ reasoning: ["still thinking"], stop: "length" }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(/inside the model's reasoning, before any answer/);
    expect(stub.requests).toHaveLength(1);
  });

  test(`${provider}: a cut inside a tool call's arguments cannot be continued`, async () => {
    stub = await startModelStub([{ toolCalls: [{ name: "lookup", arguments: '{"q":"os' }], stop: "length" }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn, tools: [{ name: "lookup", description: "", parameters: { type: "object" } }] })).rejects.toThrow(
      /inside the arguments of a tool call/,
    );
    expect(stub.requests).toHaveLength(1);
  });
}

test("a continuation that ends in a tool call is executed by the tool loop", async () => {
  stub = await startModelStub([
    { text: ["Let me "], stop: "length" },
    { text: [" check."], toolCalls: [{ name: "lookup", arguments: "{}" }] },
    { text: ["Sunny."] },
  ]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 8 });
  let ran = 0;
  const result = await runToolLoop({ system: "s", prompt: "p", tools: { lookup: { parameters: { type: "object" }, execute: async () => (ran++, "sunny") } } });
  expect(ran).toBe(1);
  expect(result.text).toBe("Sunny.");
});

// ── pause_turn (spec 056 FR-018, design decision Q-4) ───────────────────────

const SEARCH_USE = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "oslo" } };
const SEARCH_RESULT = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://yr.no", title: "Yr" }] };

test("Anthropic: a paused turn is resumed with its server-tool blocks as the prefill, counted towards N", async () => {
  stub = await startModelStub([{ native: [SEARCH_USE, SEARCH_RESULT], stop: "pause" }, { text: ["Sunny in Oslo."] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 64 });
  const result = await callModel({ messages: userTurn, nativeTools: [{ type: "web_search_20250305", name: "web_search" }] });
  expect(result.text).toBe("Sunny in Oslo.");
  expect(result.continuations).toBe(1);
  const prefill = (stub.requests[1].body.messages as { role: string; content: unknown }[]).at(-1);
  expect(prefill).toEqual({ role: "assistant", content: [SEARCH_USE, SEARCH_RESULT] });
  expect(result.native).toEqual({ api: "anthropic-messages", content: [SEARCH_USE, SEARCH_RESULT, { type: "text", text: "Sunny in Oslo." }] });
});

test("Anthropic: with continuations off, a paused turn fails naming it", async () => {
  stub = await startModelStub([{ native: [SEARCH_USE, SEARCH_RESULT], stop: "pause" }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 64, maxContinuations: 0 });
  await expect(callModel({ messages: userTurn })).rejects.toThrow(/paused a long-running turn; continuing a reply is off/);
});

// ── A dropped stream: no completion signal, after text (spec 066) ───────────
//
// A self-hosted server that stalls, OOMs or hits its keep-alive timeout ends
// the SSE stream mid-reply WITHOUT a completion signal — `Attempt.end` is
// "no-signal". `callModel` threw a hard `cut-off` for that, before the
// continuation loop it was already standing in:
//
//   if (a.end === "no-signal") {
//     const failed = judgeUnfinished(undefined, probe, ctx);   // -> cut-off
//     …
//     throw failed;
//   }
//
// so "Continue a cut-off reply" — 3 by default on every endpoint that is not
// OpenAI's own — was silently defeated in exactly the local-server environment
// where a dropped stream is the dominant cut-off mode (self-heal case 0039).
// A dropped stream that produced reply text is now continued by the one
// existing mechanism, the assistant prefill; a stream with nothing to prefill
// stays the hard cut-off it was.

import { ModelCallError, type ContinuationRecord } from "../../src/lib/agent/model-call";

const DROPPED = [{ text: ["Once ", "upon "], noSignal: true }, { text: [" a time there was a fox."] }];
const WHOLE = "Once upon a time there was a fox.";
const CUT = /The reply was cut off: the stream ended before the provider signalled completion/;

const DROP_APIS = [
  ["anthropic", "anthropic-messages"],
  ["openai-compatible", "chat-completions"],
  ["openai-responses", "responses"],
] as const;

for (const [provider, api] of DROP_APIS) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: a stream that ends without a completion signal after text is continued from its text`, async () => {
    stub = await startModelStub(DROPPED);
    // `openai-responses` defaults to 0 continuations (OpenAI's own API); the
    // setting is what decides, not the API, so it is set here.
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 64, maxContinuations: 3 });
    const shown: string[] = [];
    const { value, msgs } = await withLogs(() =>
      callModel({ messages: userTurn, onDelta: (d) => d.kind === "text" && shown.push(d.delta) }),
    );
    expect(value.text).toBe(WHOLE);
    expect(shown.join(""), "what a viewer saw is exactly the returned text").toBe(WHOLE);
    expect(value.continuations).toBe(1);
    expect(stub.requests).toHaveLength(2);
    const prefill = (stub.requests[1].body[api === "responses" ? "input" : "messages"] as { role: string; content: unknown }[]).at(-1);
    expect(prefill?.role).toBe("assistant");
    expect(JSON.stringify(prefill?.content)).toContain("Once upon");
    expect(msgs.filter((m) => m === "reply continued")).toHaveLength(1);
  });
}

for (const [provider, api] of DROP_APIS.slice(0, 2)) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: a stream that keeps dropping is still unfinished after 3 continuations`, async () => {
    stub = await startModelStub([{ text: ["more"], noSignal: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(/still unfinished after 3 continuations of 8 tokens/);
    expect(stub.requests).toHaveLength(4);
  });

  test(`${provider}: with continuations off, a dropped stream that produced a reply says so`, async () => {
    stub = await startModelStub([{ text: ["half an answ"], noSignal: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8, maxContinuations: 0 });
    const err = await callModel({ messages: userTurn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as ModelCallError).kind).toBe("cut-off-continuation-off");
    expect((err as ModelCallError).message).toMatch(
      /A reply was produced but the stream ended before the provider signalled completion; continuing a cut-off reply is off for this provider/,
    );
    expect(stub.requests).toHaveLength(1);
  });

  test(`${provider}: a dropped stream that produced no text is still cut off`, async () => {
    stub = await startModelStub([{ noSignal: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(CUT);
    expect(stub.requests, "nothing to prefill: not continued").toHaveLength(1);
  });

  test(`${provider}: a dropped stream whose last unit was a tool call is still cut off`, async () => {
    stub = await startModelStub([{ text: ["Let me look "], toolCalls: [{ name: "lookup", arguments: '{"q":"os' }], noSignal: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(
      callModel({ messages: userTurn, tools: [{ name: "lookup", description: "", parameters: { type: "object" } }] }),
    ).rejects.toThrow(CUT);
    expect(stub.requests, "a partial tool call cannot be prefilled").toHaveLength(1);
  });

  test(`${provider}: a dropped stream whose only text is whitespace is still cut off`, async () => {
    stub = await startModelStub([{ text: ["  \n "], noSignal: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 8 });
    await expect(callModel({ messages: userTurn })).rejects.toThrow(CUT);
    expect(stub.requests).toHaveLength(1);
  });
}

test("a Stop mid-stream is still a Stop: the abort is not continued as a dropped stream", async () => {
  // Neither SDK throws when a stream is aborted mid-iteration — both end the
  // iterator normally — so a Stop arrives here as `no-signal` WITH text, which
  // is the shape of a dropped stream. The judgement's own order decides: a
  // Stop is a Stop before it is anything else.
  stub = await startModelStub([{ text: Array.from({ length: 40 }, (_, i) => `word${i} `), deltaDelayMs: 50 }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const stop = new AbortController();
  const { value, msgs } = await withLogs(async () =>
    (await Promise.allSettled([callModel({ messages: userTurn, signal: stop.signal, onDelta: () => stop.abort() })]))[0],
  );
  expect(value.status).toBe("rejected");
  expect(String((value as PromiseRejectedResult).reason?.name)).toMatch(/Abort/);
  expect(msgs.filter((m) => m === "reply continued"), "a stopped reply is not continued").toEqual([]);
});

test("a call made with an already-stopped signal is the abort the caller raised, before any request", async () => {
  // The same rule from the other side: the judgement asks about the caller's
  // signal first, so an abort the SDK DOES throw comes back as itself rather
  // than as a reply that could be continued.
  stub = await startModelStub([{ text: ["never asked for"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 8 });
  const stop = new AbortController();
  stop.abort();
  const err = await callModel({ messages: userTurn, signal: stop.signal }).catch((e: unknown) => e);
  expect(err, "the SDK's own abort error, not a named model-call failure").not.toBeInstanceOf(ModelCallError);
  expect(String((err as Error).message)).toMatch(/abort/i);
  expect(stub.requests, "nothing was sent").toHaveLength(0);
});

test("a request that never left BOS is not a dropped stream either: a misconfigured base URL propagates as itself", async () => {
  // The other side of the same rule, one step earlier: a base URL that cannot
  // even be parsed — here an unclosed IPv6 bracket, a typo in Settings → AI
  // Provider — throws a plain TypeError from the SDK's URL building before
  // anything is sent. It is not an abort, not an SDK API error, and the stream
  // never started, so `judgeUnfinished` hands it back untouched ("rethrow"):
  // calling it a cut-off would report a reply that never existed as truncated,
  // and the user would never learn their base URL is unusable.
  stub = await startModelStub([{ text: ["never asked for"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: "http://[::1:1234/v1", maxTokens: 8 });
  const err = await callModel({ messages: userTurn }).catch((e: unknown) => e);
  expect(err, "the transport's own error, not a named model-call failure").not.toBeInstanceOf(ModelCallError);
  expect(String((err as Error).message)).toMatch(/Invalid URL/);
  expect(stub.requests, "nothing was sent").toHaveLength(0);
});

test("a connection that never opened is not a dropped stream: the error itself propagates", async () => {
  // `no-signal` is about a stream that STARTED and stopped. A request that
  // never got a response has no reply to continue and no cut-off to name — the
  // transport's own error is what the caller needs to see.
  stub = await startModelStub([{ text: ["unreachable"] }]);
  const base = stub.openaiBase;
  await stub.close();
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: base, maxTokens: 8 });
  await expect(callModel({ messages: userTurn })).rejects.toThrow(/ECONNREFUSED|[Cc]onnection error/);
});

// ── No configured output budget ─────────────────────────────────────────────

test("openai-compatible: a dropped stream is continued on a provider with no configured output budget", async () => {
  // `maxTokens` unset is the common local-server setup (the server's own
  // default decides). There is no budget to report, so the continuation
  // record carries none — never a fabricated zero — and the held trailing
  // whitespace of the finished reply is released to the viewer.
  stub = await startModelStub([{ text: ["Half an answ"], noSignal: true }, { text: ["er, then the rest.  "] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  const shown: string[] = [];
  const records: ContinuationRecord[] = [];
  const result = await callModel({
    messages: userTurn,
    onContinuation: (c) => records.push(c),
    onDelta: (d) => d.kind === "text" && shown.push(d.delta),
  });
  expect(result.text).toBe("Half an answer, then the rest.  ");
  expect(shown.join(""), "including the whitespace held back until the end").toBe(result.text);
  expect(records).toEqual([{ continuation: 1, of: 3 }]);
});

test("openai-compatible: with no configured output budget, the exhausted failure names the provider's default", async () => {
  stub = await startModelStub([{ text: ["more"], noSignal: true }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  await expect(callModel({ messages: userTurn })).rejects.toThrow(
    /still unfinished after 3 continuations of the provider's default output budget/,
  );
});

// ── Naming a provider BOS has no metadata for ───────────────────────────────

test("a provider BOS's table does not know is still named in the failure, by its own id", async () => {
  // Every named failure is prefixed with the provider it happened against
  // (errors.ts, `providerLabel`), read from BOS's `PROVIDERS` table. A
  // `provider.json` can name a provider that table has no entry for — written
  // by a newer or older BOS, or edited by hand — and the label falls back to
  // the id as configured. The failure must still say WHICH endpoint dropped
  // the reply; "undefined at http://… " names nothing a user can act on.
  stub = await startModelStub([{ text: ["half an answ"], noSignal: true }]);
  writeProvider(env.dir, { provider: "some-local-runtime", baseUrl: stub.openaiBase, maxTokens: 8, maxContinuations: 0 });
  const err = await callModel({ messages: userTurn }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ModelCallError);
  const message = (err as ModelCallError).message;
  expect(message).toContain(`some-local-runtime at ${stub.openaiBase} (stub-model):`);
  expect(message, "the unknown id itself, never a blank where the label would be").not.toContain("undefined");
});
