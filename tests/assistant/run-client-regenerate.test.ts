// BOS's own Regenerate keeps the user's message (059 FR-023, design §3.10).
//
//   npm run test:unit -- tests/assistant/run-client-regenerate.test.ts
//
// §3.10: "BOS's own `handleRegenerate` becomes a caller, and stops re-creating
// the user message under a new id". T022 was marked done; the button
// (MessageListV2.tsx) still sent
//
//     sendMessage(conversationId, agentId, lastUserMessage.content ?? "", { editOfMessageId: lastUserMessage.id })
//
// — an EDIT carrying the same text, so every Regenerate deleted the user's
// message and appended a copy under a new id, and anything that pointed at the
// old id (a rating, an item's record) was orphaned. A content-less start is a
// regenerate; one with a message is an edit.

import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";

const GLOBALS = ["window", "localStorage", "sessionStorage", "requestAnimationFrame", "addEventListener", "removeEventListener"] as const;
const savedFetch = globalThis.fetch;
const savedGlobals = Object.fromEntries(GLOBALS.map((k) => [k, (globalThis as Record<string, unknown>)[k]]));
const posted: Record<string, unknown>[] = [];

test.beforeAll(() => {
  const fakeStorage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  Object.assign(globalThis, {
    window: globalThis,
    localStorage: fakeStorage(),
    sessionStorage: fakeStorage(),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://bos.test");
    if (url.pathname === "/api/assistant/runs" && init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ runId: "run-regen", steered: false }), { status: 201 });
    }
    // The run's event stream: an immediate end, so nothing is left attached.
    return new Response("", { status: 200 });
  }) as typeof fetch;
});
test.afterAll(() => {
  globalThis.fetch = savedFetch;
  for (const key of GLOBALS) {
    if (savedGlobals[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = savedGlobals[key];
  }
});

test("regenerateReply starts a run with NO message — a regenerate, not an edit", async () => {
  const { regenerateReply } = await import("../../src/lib/assistant/client/run-client");
  const result = await regenerateReply("c-regen", "assistant", "u1");
  expect(result).toMatchObject({ ok: true });
  expect(posted.at(-1)).toMatchObject({ conversationId: "c-regen", agentId: "assistant", editOfMessageId: "u1" });
  expect(posted.at(-1), "the regenerate carried a message, so the server treated it as an edit").not.toHaveProperty("message");
});

test("the Regenerate button is a caller of it", () => {
  const list = readFileSync(join(__dirname, "../../src/components/agent/v2/MessageListV2.tsx"), "utf8");
  const handler = list.slice(list.indexOf("const handleRegenerate"), list.indexOf("};", list.indexOf("const handleRegenerate")));
  expect(handler).toContain("regenerateReply(");
  expect(handler).not.toContain("sendMessage(");
});
