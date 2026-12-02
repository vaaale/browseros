// 059's run options reach the route FROM AN APP (059 FR-022 – FR-024; the
// defect found by the role-play item's US1).
//
//   npm run test:unit -- tests/apps/run-options-through-broker.test.ts
//
// An installed app starts a run in two hops, and both dropped the options:
//
//   1. the iframe SDK (src/lib/iframe-sdk/index.ts) posted
//        { conversationId, agentId, message, surfaceTools, attachments }
//      and nothing else — `generation`, `editOfMessageId`, `instruction` and
//      `keepPartialOnStop` never left the app;
//   2. the broker (src/components/apps/assistant-broker.ts) forwarded the same
//      five fields, and kept its own copy of the "a message is required" rule:
//        if (!conversationId || !agentId || (!message.trim() && !attachments?.length))
//      so a content-less Regenerate or Continue was refused before any request.
//
// Whether a request needs a message is startAssistantRun's decision
// (tests/assistant/run-options-over-http.test.ts drives that through the
// route). These tests pin that each hop CARRIES the options, and that the
// broker no longer decides the policy a second time.

import { test, expect } from "@playwright/test";
import { releaseBroker, retainBroker, type BrokerEventEnvelope } from "../../src/components/apps/assistant-broker";
import { appFrame, sdkSource, settle } from "./_sdk-frame";

type Bos = { assistant: { startRun: (opts: Record<string, unknown>) => Promise<unknown> } };

const OPTIONS = { generation: "continue", editOfMessageId: "u1", instruction: "Shorter.", keepPartialOnStop: true };

// ── hop 1: the iframe SDK ──────────────────────────────────────────────────

test("the iframe SDK posts every run option to the parent", async () => {
  const frame = appFrame<Bos>(await sdkSource());
  void frame.bos.assistant.startRun({ conversationId: "c1", agentId: "a", message: "hi", ...OPTIONS });
  await settle();
  const call = frame.posted.find((m) => m.method === "assistant:start-run");
  expect(call?.params).toMatchObject({ conversationId: "c1", agentId: "a", message: "hi", ...OPTIONS });
});

test("the iframe SDK leaves an ABSENT message absent", async () => {
  // A Continue has no message. Posting `message: ""` in its place would be a
  // value the app never gave.
  const frame = appFrame<Bos>(await sdkSource());
  void frame.bos.assistant.startRun({ conversationId: "c1", agentId: "a", generation: "continue" });
  await settle();
  const call = frame.posted.find((m) => m.method === "assistant:start-run");
  expect(call?.params).toMatchObject({ generation: "continue" });
  expect(call?.params.message).toBeUndefined();
});

// ── hop 2: the broker ──────────────────────────────────────────────────────

/** Stub fetch, recording the run-start body. */
function stubStart(answer: { status: number; body: Record<string, unknown> } = { status: 201, body: { runId: "run-1" } }) {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if (url.endsWith("/api/assistant/runs") && init?.method === "POST") {
      bodies.push(JSON.parse(init.body ?? "{}"));
      return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
    }
    if (url.includes("/events?since=")) return { ok: true, status: 200, body: new ReadableStream() };
    throw new Error(`unstubbed fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { bodies, restore: () => void (globalThis.fetch = original) };
}

const target: { windowId: string; push: (m: BrokerEventEnvelope) => void } = { windowId: "win-1", push: () => {} };

test("the broker forwards every run option to the route", async () => {
  const { bodies, restore } = stubStart();
  const appId = "t-app-run-options";
  const broker = retainBroker(appId);
  try {
    const res = (await broker.handle("assistant:start-run", { conversationId: "c1", agentId: "a", message: "hi", ...OPTIONS }, target)) as { runId?: string };
    expect(res.runId).toBe("run-1");
    expect(bodies[0]).toMatchObject({ conversationId: "c1", agentId: "a", message: "hi", ...OPTIONS });
  } finally {
    releaseBroker(appId, target.windowId);
    restore();
  }
});

test("the broker sends a content-less start to the route, which decides", async () => {
  // Regenerate: an editOfMessageId and no message. The broker used to answer
  // 400 itself, without asking.
  const { bodies, restore } = stubStart();
  const appId = "t-app-run-regen";
  const broker = retainBroker(appId);
  try {
    const res = (await broker.handle("assistant:start-run", { conversationId: "c1", agentId: "a", editOfMessageId: "u1" }, target)) as { runId?: string; error?: string };
    expect(res.error).toBeUndefined();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ editOfMessageId: "u1" });
    expect(bodies[0].message).toBeUndefined();
  } finally {
    releaseBroker(appId, target.windowId);
    restore();
  }
});

test("the route's refusal of a message-less start reaches the app with its status", async () => {
  // The rule moved, it did not vanish: the route still refuses, and the app
  // hears it exactly as the route said it.
  const { bodies, restore } = stubStart({ status: 400, body: { error: "message (or attachments) are required" } });
  const appId = "t-app-run-empty";
  const broker = retainBroker(appId);
  try {
    const res = (await broker.handle("assistant:start-run", { conversationId: "c1", agentId: "a" }, target)) as { error?: string; status?: number };
    // The ROUTE refused it — not the broker's own copy of the rule, which
    // would pass this test too without the first assertion.
    expect(bodies).toHaveLength(1);
    expect(res).toMatchObject({ status: 400 });
    expect(res.error).toMatch(/message/);
  } finally {
    releaseBroker(appId, target.windowId);
    restore();
  }
});
