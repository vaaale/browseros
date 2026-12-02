// The browser side of reply versions (spec 064 FR-012a, C-2, C-7; design §6).
//
//   npm run test:unit -- tests/assistant/run-client-alternatives.test.ts
//
// The page never decides what the versions are; it applies what the server
// answered. Three answers carry the index — a history load (`GET …/messages`),
// Delete last turn (`DELETE …/messages`, which makes the turn before switchable
// again, C-2) and a switch or deletion (`…/alternatives`) — and each must reach
// the store, or `‹ n / m ›` is drawn from a stale index. A refusal (a run
// started meanwhile, another tab's stale view) must be shown, not swallowed.
//
// C-7: the error card's Retry was an edit-resubmit, which cuts the user's
// message — and with it every kept version of the reply. On a turn with kept
// versions it is a regenerate instead.
//
// A fetch stub stands in for the server, as in run-client-regenerate.test.ts.

import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { getChatState, setHistory } from "../../src/lib/assistant/client/chat-store";
import type { AlternativesIndex } from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const GLOBALS = ["window", "localStorage", "sessionStorage", "requestAnimationFrame", "addEventListener", "removeEventListener"] as const;
const savedFetch = globalThis.fetch;
const savedGlobals = Object.fromEntries(GLOBALS.map((k) => [k, (globalThis as Record<string, unknown>)[k]]));

type Req = { method: string; path: string; body?: Record<string, unknown> };
const requests: Req[] = [];
let answer: (req: Req) => Response = () => new Response("{}", { status: 200 });

test.describe.configure({ mode: "default" });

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
    const req: Req = { method: init?.method ?? "GET", path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(req);
    // A started run's event stream: an immediate end, so nothing stays attached.
    if (url.pathname.endsWith("/events")) return new Response("", { status: 200 });
    return answer(req);
  }) as typeof fetch;
});
test.afterAll(() => {
  globalThis.fetch = savedFetch;
  for (const key of GLOBALS) {
    if (savedGlobals[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = savedGlobals[key];
  }
});
test.beforeEach(() => {
  requests.length = 0;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let seq = 0;
const conv = () => `c-client-alt-${++seq}`;
const user: ChatMessage = { id: "u1", role: "user", content: "a poem" };
const reply = (id: string): ChatMessage => ({ id, role: "assistant", content: `poem ${id}` });
const TWO: AlternativesIndex = { turns: { u1: { order: ["r1", "r2"], inactive: { r1: ["r1"] } } } };
const SWITCHED: AlternativesIndex = { turns: { u1: { order: ["r1", "r2"], inactive: { r2: ["r2"] } } } };

test("loadHistory keeps the index the server answered", async () => {
  const { loadHistory } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  answer = () => json({ messages: [user, reply("r2")], alternatives: TWO });
  expect(await loadHistory(c)).toBe(true);
  expect(getChatState(c).alternatives).toEqual(TWO);
});

test("deleteLastTurn keeps the index the server answered — the turn before is switchable again (C-2)", async () => {
  const { deleteLastTurn } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  setHistory(c, [user, reply("r2"), { id: "u2", role: "user", content: "more" }, reply("s1")]);
  answer = () => json({ messages: [user, reply("r2")], alternatives: TWO });
  expect(await deleteLastTurn(c)).toEqual({ ok: true });
  expect(getChatState(c).alternatives).toEqual(TWO);
});

test("switchReply posts the switch and applies the server's answer", async () => {
  const { switchReply } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  setHistory(c, [user, reply("r2")], TWO);
  answer = () => json({ messages: [user, reply("r1")], alternatives: SWITCHED });

  expect(await switchReply(c, "u1", "r1")).toEqual({ ok: true });

  expect(requests.at(-1)).toEqual({ method: "POST", path: `/api/assistant/conversations/${c}/alternatives`, body: { turnId: "u1", alternativeId: "r1" } });
  expect(getChatState(c).messages.map((m) => m.id)).toEqual(["u1", "r1"]);
  expect(getChatState(c).alternatives).toEqual(SWITCHED);
});

test("deleteReplyVersion deletes and applies the server's answer", async () => {
  const { deleteReplyVersion } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  setHistory(c, [user, reply("r2")], TWO);
  answer = () => json({ messages: [user, reply("r1")], alternatives: { turns: {} } });

  expect(await deleteReplyVersion(c, "u1", "r2")).toEqual({ ok: true });

  expect(requests.at(-1)).toEqual({ method: "DELETE", path: `/api/assistant/conversations/${c}/alternatives`, body: { turnId: "u1", alternativeId: "r2" } });
  expect(getChatState(c).messages.map((m) => m.id)).toEqual(["u1", "r1"]);
  expect(getChatState(c).alternatives).toEqual({ turns: {} });
});

test("a refused switch is reported, and changes nothing", async () => {
  const { switchReply } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  setHistory(c, [user, reply("r2")], TWO);
  answer = () => json({ error: "a reply is running in this conversation (run-9) — wait for it to finish" }, 409);

  const out = await switchReply(c, "u1", "r1");

  expect(out.ok).toBe(false);
  expect(getChatState(c).clientError).toMatch(/run-9/);
  expect(getChatState(c).messages.map((m) => m.id)).toEqual(["u1", "r2"]);
  expect(getChatState(c).alternatives).toEqual(TWO);
});

// ── C-7: Retry on the error card ───────────────────────────────────────────

const errorCard: ChatMessage = { id: "e1", role: "assistant", content: "context length exceeded", error: true };

test("Retry on a turn WITHOUT kept versions is unchanged: an edit-resubmit with the retry prompt", async () => {
  const { retryAfterError } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  setHistory(c, [user, errorCard]);
  answer = () => json({ runId: "run-retry-1", steered: false }, 201);

  await retryAfterError(c, "assistant", "context length exceeded");

  const posted = requests.find((r) => r.path === "/api/assistant/runs")?.body;
  expect(posted).toMatchObject({ conversationId: c, editOfMessageId: "u1" });
  expect(String(posted?.message)).toContain("context length exceeded");
});

test("Retry on a turn WITH kept versions regenerates — the user's message and its versions stay (C-7)", async () => {
  const { retryAfterError } = await import("../../src/lib/assistant/client/run-client");
  const c = conv();
  // A regenerate failed: r1 and r2 are kept, the error card is the current reply.
  setHistory(c, [user, errorCard], { turns: { u1: { order: ["r1", "r2"], inactive: { r1: ["r1"], r2: ["r2"] } } } });
  answer = () => json({ runId: "run-retry-2", steered: false }, 201);

  await retryAfterError(c, "assistant", "context length exceeded");

  const posted = requests.find((r) => r.path === "/api/assistant/runs")?.body;
  expect(posted).toMatchObject({ conversationId: c, editOfMessageId: "u1" });
  expect(posted, "an edit cuts the user's message and every kept version").not.toHaveProperty("message");
});

test("the error card's Retry is a caller of it", () => {
  const list = readFileSync(join(__dirname, "../../src/components/agent/v2/MessageListV2.tsx"), "utf8");
  const handler = list.slice(list.indexOf("const handleRetry"), list.indexOf("};", list.indexOf("const handleRetry")));
  expect(handler).toContain("retryAfterError(");
  expect(handler).not.toContain("buildRetryPrompt(");
});
