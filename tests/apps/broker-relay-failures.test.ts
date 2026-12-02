// The app broker reports failures as failures (spec 061 design §7; AGENTS.md
// §1.2). assistant-broker.ts sat in eslint's BASELINE, so nothing caught what
// it swallowed:
//
//   const parsed = (await res.json().catch(() => null)) as unknown;   // relay()
//
// read a body that failed MID-READ on a successful response as an empty
// success — `{}` — so a run start whose answer was cut off looked like a start
// that returned no runId, and nothing said why. And the tail loop's bare
// `catch {}` read ANY error — a bug in event handling included — as "the
// connection dropped", and retried it in silence forever.
//
//   npm run test:unit -- tests/apps/broker-relay-failures.test.ts

import { test, expect } from "@playwright/test";
import { releaseBroker, retainBroker } from "../../src/components/apps/assistant-broker";

function stubStart(json: () => Promise<unknown>, status: number) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/api/assistant/runs")) return { ok: status < 400, status, json };
    throw new Error(`unstubbed fetch: ${url}`);
  }) as unknown as typeof fetch;
  return () => void (globalThis.fetch = original);
}
const target = { windowId: "w", push: () => undefined };
const start = { conversationId: "c", agentId: "a", message: "hi" };

test("a successful answer whose body could not be read is an error, not an empty success", async () => {
  const restore = stubStart(async () => {
    throw new TypeError("network error while reading the body");
  }, 201);
  const broker = retainBroker("t-relay-cut");
  try {
    const reply = (await broker.handle("assistant:start-run", start, target)) as { error?: string; status?: number };
    expect(reply.error).toMatch(/network error while reading the body/);
  } finally {
    releaseBroker("t-relay-cut", "w");
    restore();
  }
});

test("a failure that is not JSON (a proxy's page) is still the status, not a crash", async () => {
  const restore = stubStart(async () => {
    throw new SyntaxError("Unexpected token '<'");
  }, 502);
  const broker = retainBroker("t-relay-html");
  try {
    const reply = (await broker.handle("assistant:start-run", start, target)) as { error?: string; status?: number };
    expect(reply.status).toBe(502);
    expect(reply.error).toMatch(/502/);
  } finally {
    releaseBroker("t-relay-html", "w");
    restore();
  }
});
