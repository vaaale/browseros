// The turn record: what was actually SENT, and what came back
// (060 FR-013, FR-014, FR-014a, SC-004; design §3.9, §8 rows 17, 18, 19).
//
//   npm run test:unit -- tests/agent/turn-record.test.ts
//
// Nothing could see a model request. An item that wants to show what its
// character was told, a cost meter, a debugging view — all of them had to
// reconstruct the request from BOS's own `ModelCallRequest`, which is a
// DESCRIPTION of the intent, not the request: it is BOS's transcript shape
// before any converter has run, before tool declarations are translated,
// before a continuation prefill is appended, and before any sampling parameter
// the provider does not accept has been dropped.
//
// So the record is taken inside the converter, from the very object handed to
// the SDK. These tests prove that by comparing the record against what the
// STUB SERVER actually received — the only witness that cannot be fooled by
// the record and the assertion sharing a mistake.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubApi } from "./_model-stub";
import { callModel } from "../../src/lib/agent/model-call";
import type { ModelRequestRecord, ModelResponseRecord, TurnRecorder } from "../../src/lib/agent/model-call/record";
import { composeHooks, RUN_HOOK_TIMEOUT_MS, type HookSet, type RunHooks } from "../../src/lib/assistant/hooks";
import type { HookContext } from "../../src/lib/assistant/hooks";
import { testHookContext } from "../assistant/_scoped-hooks";

const PROVIDERS: { provider: string; api: StubApi }[] = [
  { provider: "anthropic", api: "anthropic-messages" },
  { provider: "openai-compatible", api: "chat-completions" },
  { provider: "openai-responses", api: "responses" },
];

const SECRET = "sk-super-secret-key-9f3a";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("turn-record");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

interface Recorded {
  requests: ModelRequestRecord[];
  responses: ModelResponseRecord[];
  recorder: TurnRecorder;
}

function recorded(): Recorded {
  const requests: ModelRequestRecord[] = [];
  const responses: ModelResponseRecord[] = [];
  return {
    requests,
    responses,
    recorder: {
      request: async (r) => void requests.push(r),
      response: async (r) => void responses.push(r),
    },
  };
}

for (const { provider, api } of PROVIDERS) {
  test.describe(provider, () => {
    test("the record IS the body the server received", async () => {
      stub = await startModelStub([{ text: ["hello ", "world"] }]);
      writeProvider(env.dir, {
        provider,
        baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
        apiKey: SECRET,
        maxTokens: 4096,
      });
      const r = recorded();

      await callModel({
        system: "You are a fixture.",
        messages: [{ id: "u1", role: "user", content: "hi" }],
        messageId: "m-reply",
        recorder: r.recorder,
      });

      expect(r.requests, "nothing was recorded").toHaveLength(1);
      const rec = r.requests[0];
      expect(rec.provider).toBe(provider);
      expect(rec.api).toBe(api);
      expect(rec.model).toBe("stub-model");
      expect(rec.messageId).toBe("m-reply");
      expect(rec.attempt).toBe(0);
      expect(rec.dropped, "empty, never absent").toEqual([]);
      expect(rec.startedAt).toBeGreaterThan(0);

      // THE assertion. The stub is the only independent witness of what was
      // sent: every field the record claims must be on the wire, with the same
      // value. `signal`/`stream` aside, this is the converter's own body.
      const onWire = stub.requests[0].body;
      expect(onWire.model).toBe(rec.body.model);
      for (const [key, value] of Object.entries(rec.body)) {
        if (key === "stream") continue;
        expect(JSON.stringify(onWire[key]), `${key} differs from what the server received`).toBe(JSON.stringify(value));
      }
    });

    test("row 18: no credential, anywhere in the record", async () => {
      // It holds by construction — the key and the authorization header live
      // in transport.ts, never in a body — which is exactly why it is worth
      // asserting rather than trusting. A converter that one day put auth in a
      // body would hand every observer a key, silently.
      stub = await startModelStub([{ text: ["ok"] }]);
      writeProvider(env.dir, {
        provider,
        baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
        apiKey: SECRET,
        maxTokens: 4096,
      });
      const r = recorded();

      await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], recorder: r.recorder });

      // The stub really did receive the key, so this is not vacuous: the
      // credential exists, it travelled, and it is not in the record.
      const headers = JSON.stringify(stub.requests[0].headers);
      expect(headers, "the key never reached the server — the test proves nothing").toContain(SECRET);

      const everything = JSON.stringify([...r.requests, ...r.responses]);
      expect(everything).not.toContain(SECRET);
      expect(everything.toLowerCase()).not.toContain("authorization");
      expect(everything.toLowerCase()).not.toContain("api-key");
    });

    test("the response record carries what came back, and what it cost", async () => {
      stub = await startModelStub([{ text: ["the ", "answer"], usage: { input: 11, output: 7 } }]);
      writeProvider(env.dir, {
        provider,
        baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
        maxTokens: 4096,
      });
      const r = recorded();

      await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], messageId: "m-reply", recorder: r.recorder });

      expect(r.responses).toHaveLength(1);
      const res = r.responses[0];
      expect(res.text).toBe("the answer");
      expect(res.messageId).toBe("m-reply");
      expect(res.toolCalls).toEqual([]);
      expect(res.usage).toMatchObject({ inputTokens: 11, outputTokens: 7 });
      expect(res.durationMs).toBe(res.endedAt - res.startedAt);
      expect(res.error).toBeUndefined();
    });

    test("the response record says when the first output arrived — time to first token", async () => {
      // An item's Monitor shows time to first token (role-play FR-033); the
      // record had only start and end, so nothing could. Asserted on ORDER,
      // never on a duration: the first delta lands before the later, delayed
      // ones, so it is strictly before the end.
      stub = await startModelStub([{ reasoning: ["hm"], text: ["a", "b", "c"], deltaDelayMs: 40 }]);
      writeProvider(env.dir, {
        provider,
        baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
        maxTokens: 4096,
      });
      const r = recorded();

      await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], recorder: r.recorder });

      const res = r.responses[0];
      expect(res.firstTokenAt, "no first-token time on the record").toBeDefined();
      expect(res.firstTokenAt!).toBeGreaterThanOrEqual(res.startedAt);
      expect(res.firstTokenAt!).toBeLessThan(res.endedAt);
    });

    test("a FAILED attempt is recorded too, with its kind", async () => {
      // The failures are the ones worth watching. A recorder that only fired
      // on success would leave an observer with a request that never visibly
      // finished.
      // No text at all: a stream that drops having produced NOTHING has nothing
      // to prefill, so it stays the hard `cut-off` (spec 066) and fails on its
      // first attempt — which is what this test is about. A drop that DID
      // produce text is now continued instead, and is covered by
      // tests/agent/model-call-continuation.test.ts.
      stub = await startModelStub([{ noSignal: true }]);
      writeProvider(env.dir, {
        provider,
        baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase,
        maxTokens: 4096,
      });
      const r = recorded();

      await expect(callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], recorder: r.recorder })).rejects.toThrow();

      expect(r.requests, "the request was still recorded").toHaveLength(1);
      expect(r.responses).toHaveLength(1);
      expect(r.responses[0].error?.kind, "a named kind, not a flattened string").toBeTruthy();
      expect(r.responses[0].text).toBeUndefined();
    });
  });
}

test("a continued reply records every attempt, not just the last", async () => {
  // A continuation is a second REQUEST. A record that fired once would
  // under-count what the turn cost, which is the main thing a cost meter is
  // for.
  stub = await startModelStub([{ text: ["part one"], stop: "length" }, { text: [" and two"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, maxContinuations: 2 });
  const r = recorded();

  await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }], recorder: r.recorder });

  expect(r.requests.map((x) => x.attempt)).toEqual([0, 1]);
  expect(r.responses.map((x) => x.attempt)).toEqual([0, 1]);
});

test("no recorder, no work — and the call is unaffected", async () => {
  stub = await startModelStub([{ text: ["fine"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });

  const out = await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }] });
  expect(out.text).toBe("fine");
});

// ── row 19: observers are contained ─────────────────────────────────────────

const ctx: HookContext = testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" });
const REQUEST: ModelRequestRecord = {
  provider: "openai-compatible",
  api: "chat-completions",
  model: "m",
  body: {},
  dropped: [],
  attempt: 0,
  startedAt: 1,
};

const set = (id: string, hooks: RunHooks, limitMs = RUN_HOOK_TIMEOUT_MS): HookSet => ({ id, hooks, limitMs });

test("an observer that THROWS is contained and reported; the others still see it", async () => {
  const reported: string[] = [];
  const seen: string[] = [];
  const hooks = composeHooks(
    [
      set("broken", {
        onModelRequest: async () => {
          throw new Error("observer blew up");
        },
      }),
      set("good", { onModelRequest: async () => void seen.push("good") }),
    ],
    (_m, f) => reported.push(`${f.set}:${f.hook}`),
  );

  await hooks.onModelRequest!(REQUEST, ctx);

  expect(seen, "one broken observer must not silence the rest").toEqual(["good"]);
  expect(reported).toContain("broken:onModelRequest");
});

test("an observer that NEVER RETURNS is cut at its limit and reported", async () => {
  // Awaited in place, because the record of the request is a step of the turn
  // and must happen before the stream. So "unaffected" means the turn still
  // completes correctly — the limit is what keeps a hung observer from
  // becoming a hung run.
  const reported: string[] = [];
  const seen: string[] = [];
  const hooks = composeHooks(
    [
      set("hung", { onModelResponse: () => new Promise<void>(() => {}) }, 20),
      set("good", { onModelResponse: async () => void seen.push("good") }, 20),
    ],
    (_m, f) => reported.push(f.kind),
  );

  await hooks.onModelResponse!({ attempt: 0, startedAt: 1, endedAt: 2, durationMs: 1 }, ctx);

  expect(seen).toEqual(["good"]);
  expect(reported).toContain("timed-out");
});
