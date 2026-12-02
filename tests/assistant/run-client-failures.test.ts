// The chat client tells the user when it could not do something, instead of
// showing a plausible state.
//
//   npm run test:unit -- tests/assistant/run-client-failures.test.ts
//
// src/lib/assistant/client/run-client.ts wrapped every request in
// `.catch(() => undefined)` or a bare `catch {}`:
//   - loadHistory: a failed load became `setHistory(id, [])` — an EMPTY
//     conversation, indistinguishable from a new one;
//   - stopRun: a failed cancel did nothing visible — the reply kept coming
//     while the Stop button (or a voice barge-in) looked like it worked;
//   - sendFeedback: the thumb stayed lit while the rating was never saved;
//   - postToolResult: the server waited for a result that never came;
//   - a malformed event line was skipped silently, and its state lost.
// Each now reaches ChatState.clientError, which the chat renders.

import { test, expect } from "@playwright/test";

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

const GLOBALS = ["window", "localStorage", "sessionStorage", "requestAnimationFrame", "addEventListener", "removeEventListener"] as const;
const savedFetch = globalThis.fetch;
const savedGlobals = Object.fromEntries(GLOBALS.map((k) => [k, (globalThis as Record<string, unknown>)[k]]));
let handler: Handler = () => new Response("{}", { status: 404 });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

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
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    handler(new URL(String(input), "http://bos.test"), init)) as typeof fetch;
});
test.afterAll(() => {
  globalThis.fetch = savedFetch;
  for (const key of GLOBALS) {
    if (savedGlobals[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = savedGlobals[key];
  }
});

const client = () => import("../../src/lib/assistant/client/run-client");
const store = () => import("../../src/lib/assistant/client/chat-store");

test("a history that cannot be loaded is reported, not shown as an empty conversation", async () => {
  const { loadHistory } = await client();
  const { getChatState, setHistory } = await store();
  setHistory("c-hist", [{ id: "m1", role: "user", content: "hello" }]);
  handler = () => json({ error: "disk on fire" }, 500);

  await loadHistory("c-hist");
  expect(getChatState("c-hist").messages.map((m) => m.id)).toEqual(["m1"]);
  expect(getChatState("c-hist").clientError).toContain("disk on fire");
});

test("a stop that the server refused is reported (Stop, voice barge-in)", async () => {
  const { stopRun } = await client();
  const { getChatState, markRunStarting } = await store();
  markRunStarting("c-stop", "run-1");
  handler = (url) => (url.pathname.endsWith("/cancel") ? json({ error: "no such run" }, 500) : json({}));

  expect(await stopRun("c-stop")).toEqual({ ok: false, error: expect.stringContaining("no such run") });
  expect(getChatState("c-stop").clientError).toContain("no such run");
});

test("a rating that was not saved is taken back and reported", async () => {
  const { sendFeedback } = await client();
  const { getChatState, setHistory } = await store();
  setHistory("c-fb", [{ id: "a1", role: "assistant", content: "hi" }]);
  handler = () => json({ error: "read-only" }, 409);

  await sendFeedback("c-fb", "a1", "up");
  expect(getChatState("c-fb").messages[0]!.feedback).toBeUndefined();
  expect(getChatState("c-fb").clientError).toContain("read-only");
});

/** A run whose event stream is the given NDJSON lines. */
function streamOf(lines: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(lines.join("\n") + "\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200 });
}
const ev = (seq: number, e: Record<string, unknown>) => JSON.stringify({ seq, ts: seq, runId: "run-ev", ...e });

test("a malformed event line is reported, and the events around it still apply", async () => {
  const { attachToRun } = await client();
  const { getChatState, markRunStarting } = await store();
  markRunStarting("c-ev", "run-ev");
  handler = (url) =>
    url.pathname.endsWith("/events")
      ? streamOf([
          ev(1, { type: "text_delta", messageId: "a1", delta: "Hi" }),
          "{not json",
          ev(2, { type: "run_finished", reason: "completed" }),
        ])
      : json({ title: "" });

  await attachToRun("c-ev", "run-ev");
  expect(getChatState("c-ev").finishReason).toBe("completed");
  expect(getChatState("c-ev").clientError).toMatch(/event/i);
});

test("a frontend tool's result that cannot be delivered is reported", async () => {
  const { attachToRun, registerFrontendTool } = await client();
  const { getChatState, markRunStarting } = await store();
  markRunStarting("c-tool", "run-tool");
  const off = registerFrontendTool("probe_tool", async () => "done");
  let posted = false;
  handler = (url) => {
    if (url.pathname.endsWith("/events"))
      return streamOf([
        JSON.stringify({ seq: 1, ts: 1, runId: "run-tool", type: "tool_call", callId: "t1", name: "probe_tool", args: "{}", execution: "frontend" }),
        JSON.stringify({ seq: 2, ts: 2, runId: "run-tool", type: "run_finished", reason: "cancelled" }),
      ]);
    if (url.pathname.endsWith("/tool-results")) {
      posted = true;
      return json({ error: "run is gone" }, 404);
    }
    return json({});
  };
  try {
    await attachToRun("c-tool", "run-tool");
    await expect.poll(() => posted).toBe(true);
    await expect.poll(() => getChatState("c-tool").clientError ?? "").toContain("probe_tool");
  } finally {
    off();
  }
});
