// A provider (or the body-limited proxy in front of it) rejecting an over-large
// request with HTTP 413 used to leak the SDK's raw string `413 status code (no
// body)` straight up to the model turn, where it surfaced with no named,
// human-legible failure (self-heal case EHS-0037, classified unhandled_exception).
// Now the model-call layer NAMES it: a provider-prefixed, typed `request-too-large`
// ModelCallError that carries the measured serialized request-body byte size, logged
// once under the model-call component — and NOTHING else changes. Every other
// status and every non-error path behaves exactly as before.
//
//   npm run test:unit -- tests/agent/model-call-request-too-large.test.ts
//
// The 413 is driven through the REAL transport seam: callModel → the SDK client
// built with `fetch: streamingFetch(probe)` → a loopback stub that answers 413
// (tests/_model-stub). The `TransportProbe` is the one channel from that seam
// (where the serialized request body is present) to judgeUnfinished (where the
// named failure is built).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import {
  startModelStub, writeProvider, jsonErrorUnderSse, plainJsonBody,
  type ModelStub, type StubApi,
} from "./_model-stub";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import OpenAI from "openai";
import { callModel, ModelCallError } from "@/lib/agent/model-call";
import { streamingFetch } from "@/lib/agent/model-call/transport";
import { failure, judgeUnfinished, type CallContext } from "@/lib/agent/model-call/errors";
import type { TransportProbe } from "@/lib/agent/model-call/types";
import type { ProviderConfig } from "@/lib/agent/provider";

/** The settled outcome of `fn()` and what it logged. */
async function captureOutcome<T>(fn: () => Promise<T>) {
  const { result: outcome, records } = await captureLogs(async () => (await Promise.allSettled([fn()]))[0]);
  return { outcome, records };
}

const PROBE = (): TransportProbe => ({ started: false, nonStreamed: false });
const CTX: CallContext = {
  config: { provider: "openai-compatible", model: "stub-model", baseUrl: "http://127.0.0.1:9" } as ProviderConfig,
  api: "chat-completions",
};

// A 413 is a deterministic size rejection: the probe flags it, and the measured
// body size rides along (or is marked unknown, never a fake zero).

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-request-too-large");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

// ── US1: the 413 is named, not leaked ────────────────────────────────────────

// T002 — 413 with an empty body (the SDK's "413 status code (no body)" text).
for (const [provider, api] of [["anthropic", "anthropic-messages"], ["openai-compatible", "chat-completions"], ["openai-responses", "responses"]] as [string, StubApi][]) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: a 413 with an empty body is the named request-too-large, not the raw SDK string`, async () => {
    stub = await startModelStub([{ raw: { status: 413, contentType: "application/json", body: "" } }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    const { outcome, records } = await captureOutcome(() =>
      callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] }),
    );
    expect(outcome.status).toBe("rejected");
    const err = (outcome as PromiseRejectedResult).reason as ModelCallError;
    expect(err).toBeInstanceOf(ModelCallError);
    expect(err.kind).toBe("request-too-large");
    // Provider-prefixed and names the failure; the model in the label proves it
    // went through failure() (which prepends providerLabel), not a raw passthrough.
    expect(err.message).toMatch(/too large/);
    expect(err.message).toContain("stub-model");
    expect(err.message).not.toMatch(/^413 status code/);
    // The raw SDK string is the CAUSE, not the head of the message.
    expect(err.cause).toBeInstanceOf(Error);
    expect(String((err.cause as Error).message)).toMatch(/413/);
    // Logged once under the model-call component, under the new kind.
    const warns = records.filter((r) => r.component === "agent.model-call" && r.level === "warn");
    expect(warns).toHaveLength(1);
    expect((warns[0].data as { kind: string }).kind).toBe("request-too-large");
  });

  // T003 — a 413 WITH a JSON error body is still request-too-large: it is NOT
  // routed to the 2xx→400 JSON-error re-emit (which only runs on a 2xx) and NOT
  // misread as a 400. (FR-007, C3.)
  test(`${provider}: a 413 with a JSON body is still request-too-large, not a 400`, async () => {
    stub = await startModelStub([
      { raw: { status: 413, contentType: "application/json", body: JSON.stringify({ error: { message: "payload too large (stub)" } }) } },
    ]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    const { outcome } = await captureOutcome(() =>
      callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] }),
    );
    expect(outcome.status).toBe("rejected");
    const err = (outcome as PromiseRejectedResult).reason as ModelCallError;
    expect(err).toBeInstanceOf(ModelCallError); // the named one, not the raw 400 passthrough
    expect(err.kind).toBe("request-too-large");
    expect(err.message).toMatch(/too large/);
  });

  // T004 — the 413's log record carries the MEASURED serialized body byte size —
  // a large, unambiguous body so the count is tight, verified against the request
  // the transport actually saw (the stub records the parsed body on the wire).
  test(`${provider}: the 413 log carries the measured serialized body byte size`, async () => {
    const big = "x".repeat(100_000);
    stub = await startModelStub([{ raw: { status: 413, contentType: "application/json", body: "" } }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    const { outcome, records } = await captureOutcome(() =>
      callModel({ messages: [{ id: "u1", role: "user", content: big }] }),
    );
    expect(outcome.status).toBe("rejected");
    const warns = records.filter((r) => r.component === "agent.model-call" && r.level === "warn");
    expect(warns).toHaveLength(1);
    const data = warns[0].data as { kind: string; requestBytes?: number };
    expect(data.kind).toBe("request-too-large");
    // A number, not a placeholder: the big body dominates the serialized request.
    expect(typeof data.requestBytes).toBe("number");
    expect(data.requestBytes!).toBeGreaterThan(50_000);
    // And it matches, within a small tolerance, the serialized wire size the
    // stub actually received (JSON.stringify of the recorded parsed body).
    const expected = Buffer.byteLength(JSON.stringify(stub.requests[0].body), "utf8");
    expect(Math.abs(data.requestBytes! - expected), `measured ${data.requestBytes} vs expected ${expected}`).toBeLessThan(256);
  });
}

// ── US1/US2: non-413 regression + streaming happy-path untouched ─────────────

// T006 — every non-413 status behaves exactly as before: the raw provider error
// is returned UNCHANGED (not a ModelCallError, not a false-positive
// request-too-large), and no request-too-large log is emitted. (FR-004, SC-003.)
for (const status of [400, 401, 408, 429, 500, 502, 503, 504] as const) {
  test(`a non-413 status (${status}) is the unchanged provider error, not request-too-large`, async () => {
    stub = await startModelStub([
      { raw: { status: status as number, contentType: "application/json", body: JSON.stringify({ error: { message: `stub error ${status}` } }) } },
    ]);
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
    const { outcome, records } = await captureOutcome(() =>
      callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] }),
    );
    expect(outcome.status).toBe("rejected");
    const err = (outcome as PromiseRejectedResult).reason;
    expect(err).not.toBeInstanceOf(ModelCallError); // raw provider error, as before
    expect((err as { status?: number }).status).toBe(status);
    expect(records.filter((r) => (r.data as { kind?: string })?.kind === "request-too-large")).toStrictEqual([]);
  });
}

// A healthy 2xx STREAM still returns the answer — the happy-path is untouched.
test("a 2xx stream resolves with its answer (happy path unchanged)", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const { outcome } = await captureOutcome(() => callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] }));
  expect(outcome.status).toBe("fulfilled");
  expect((outcome as PromiseFulfilledResult<{ text: string }>).value.text).toBe("ok");
});

// T007 — the `res.ok && res.body` peek/replay path is unchanged:
test("a 2xx { with a top-level error is still re-emitted as the server's 400", async () => {
  stub = await startModelStub([jsonErrorUnderSse("context length exceeded (stub)")]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  await expect(callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] })).rejects.toThrow("context length exceeded (stub)");
});

test("a 2xx single-JSON-body answer is still named non-streamed", async () => {
  stub = await startModelStub([plainJsonBody("chat-completions")]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  await expect(callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] })).rejects.toThrow(
    /this server answered without streaming; BOS requires a provider that streams/,
  );
});

// ── US2: unknown size is marked unknown, never a fake zero or "huge" ────────

// T005a — the transport measures a STRING body exactly and leaves a non-string
// body undefined (it cannot be measured without consuming it). Driven at
// streamingFetch itself, where init.body is present.
test("streamingFetch measures a string 413 body and leaves a non-string body unknown", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // A non-string body (a Blob / Uint8Array edge): flagged, size unknown, no crash.
    const unmeasured: TransportProbe = PROBE();
    globalThis.fetch = (async () => new Response("", { status: 413, statusText: "Payload Too Large" })) as typeof fetch;
    const r = await streamingFetch(unmeasured)("http://127.0.0.1/x", { method: "POST", body: new Uint8Array([1, 2, 3]) });
    expect(r.status).toBe(413);
    expect(unmeasured.requestTooLarge).toBe(true);
    expect(unmeasured.requestBytes).toBeUndefined();

    // A string body: measured exactly, byte-for-byte, as the transport sends it.
    const measured: TransportProbe = PROBE();
    await streamingFetch(measured)("http://127.0.0.1/x", { method: "POST", body: "hello world" });
    expect(measured.requestTooLarge).toBe(true);
    expect(measured.requestBytes).toBe(Buffer.byteLength("hello world", "utf8"));

    // A non-413: the transport does NOT flag request-too-large (no false positive).
    const not413: TransportProbe = PROBE();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch;
    await streamingFetch(not413)("http://127.0.0.1/x", { method: "POST", body: "{}" });
    expect(not413.requestTooLarge).toBeUndefined();
    expect(not413.requestBytes).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// T005b — the named failure renders "size unknown" (no bytes) and "~N bytes"
// (measured). Never an unqualified "huge", never a fake "0 bytes".
test("the message renders the measured size, or marks it unknown — never fake", () => {
  const unknown = failure("request-too-large", CTX, {});
  expect(unknown.kind).toBe("request-too-large");
  expect(unknown.message).toMatch(/size unknown/);
  expect(unknown.message).not.toMatch(/0 bytes/);
  expect(unknown.message.toLowerCase()).not.toContain("huge");

  const sized = failure("request-too-large", CTX, { bytes: 24 });
  expect(sized.message).toMatch(/~24 bytes/);
  expect(sized.message).not.toContain("huge");
});

// ── judgeUnfinished: the 413 routing and its order ───────────────────────────

const makeOpenAiError = (status: number | undefined, message?: string): OpenAI.APIError =>
  new OpenAI.APIError(status, { message }, message, new Headers());

// T011 — probe flag is PRIMARY: a 413 the transport flagged is named even before
// the generic provider-error branch, carrying the measured bytes.
test("judgeUnfinished: a probe-flagged 413 is request-too-large carrying its measured bytes", () => {
  const probe = { ...PROBE(), requestTooLarge: true, requestBytes: 1234 };
  const e = makeOpenAiError(413, "413 status code (no body)");
  const failed = judgeUnfinished(e, probe, CTX);
  expect(failed).toBeInstanceOf(ModelCallError);
  expect((failed as ModelCallError).kind).toBe("request-too-large");
  // The measured bytes ride into the message; the raw SDK error is the cause.
  expect((failed as ModelCallError).message).toMatch(/~1234 bytes/);
  expect((failed as ModelCallError).cause).toBe(e);
});

// Fallback — no probe flag, but the provider error's status is 413.
test("judgeUnfinished: a 413 by status alone (no probe flag) is still named", () => {
  const failed = judgeUnfinished(makeOpenAiError(413, "payload too large"), PROBE(), CTX);
  expect(failed).toBeInstanceOf(ModelCallError);
  expect((failed as ModelCallError).kind).toBe("request-too-large");
});

// Fallback — last resort: no status, but the message names a 413.
test("judgeUnfinished: a 413 by message alone (no status) is still named", () => {
  const failed = judgeUnfinished(new OpenAI.APIError(undefined, undefined, "413 status code (no body)", new Headers()), PROBE(), CTX);
  expect(failed).toBeInstanceOf(ModelCallError);
  expect((failed as ModelCallError).kind).toBe("request-too-large");
});

// Order — a 413 is named only after the caller's abort and the deadline are
// checked: an aborted 413 comes back as the abort, an expired deadline as deadline.
test("judgeUnfinished: an aborted 413 is the abort, ahead of request-too-large", () => {
  const probe = { ...PROBE(), requestTooLarge: true, requestBytes: 10 };
  const controller = new AbortController();
  controller.abort(); // the caller's signal: already stopped
  const ctx: CallContext = { ...CTX, userSignal: controller.signal };
  const failed = judgeUnfinished(makeOpenAiError(413), probe, ctx);
  expect(failed).not.toBeInstanceOf(ModelCallError); // the abort itself, not the named 413
});

test("judgeUnfinished: a deadline 413 is the deadline, ahead of request-too-large", () => {
  const probe = { ...PROBE(), requestTooLarge: true, requestBytes: 10 };
  const controller = new AbortController();
  controller.abort();
  const ctx: CallContext = { ...CTX, deadline: controller.signal, deadlineMs: 1000 };
  const failed = judgeUnfinished(makeOpenAiError(413), probe, ctx);
  expect(failed).toBeInstanceOf(ModelCallError);
  expect((failed as ModelCallError).kind).toBe("deadline");
});

// Any other status is left to the generic provider-error branch, unchanged.
test("judgeUnfinished: a non-413 provider error is returned unchanged", () => {
  const e = makeOpenAiError(500, "500 status code (no body)");
  const failed = judgeUnfinished(e, PROBE(), CTX);
  expect(failed).toBe(e);
});
