import { test, expect, type APIRequestContext } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { suiteDataDir } from "./rig/env.mjs";

// LIVE (spec 056 FR-017, SC-008): the one streaming model call against a REAL
// provider — the user's endpoint, a proxy in front of llama.cpp that speaks
// BOTH the Anthropic Messages API and Chat Completions — with the one resident
// model. The unit suite proves the same against loopback stubs; this proves it
// against the server the user actually runs.
//
//   BOS_E2E_LIVE_PROVIDER=wingman npm run test:e2e -- e2e/056-streaming-model-calls-live.spec.ts
//
// Opt-in, serial, and run ALONE: it rewrites the RIG's provider config (never
// the developer's own — the rig has its own data dir), so parallel specs must
// not share the window. Run after committing: the rig serves HEAD.
//
// Never another model: the server holds ONE resident model, and a request for
// another evicts it mid-stream.
//
// Calibration (R-calibration, measured 2026-10-18): asked to repeat PASSAGE
// with `/no_think`, Qwen3.8-27B thinks ~45–50 tokens, then repeats the passage
// verbatim (~165 tokens), ~2.5 s, on both APIs. CONTINUE_BUDGET = 100 cuts the
// first attempt in its TEXT (after the thinking) and finishes within two
// continuations — inside the default three.

const LIVE = process.env.BOS_E2E_LIVE_PROVIDER === "wingman";
const ANTHROPIC = { provider: "anthropic", baseUrl: "http://wingman.akhbar.lan:9090", model: "Qwen3.8-27B", apiKey: "local" };
const CHAT = { provider: "openai", baseUrl: "http://wingman.akhbar.lan:9090/v1", model: "Qwen3.8-27B", apiKey: "local" };
const CONTINUE_BUDGET = 100;

const PASSAGE =
  "The lighthouse keeper rose before dawn every morning to trim the wick and polish the great lens. He kept a logbook of every ship that passed, noting its flag, its heading and the hour. In winter the storms came in from the west, and the waves climbed the rocks until spray reached the lantern room. In summer the sea lay flat and silver, and fishing boats drifted past the point in long slow lines. His daughter learned to read from the logbook, tracing the names of ships with her finger. When she was twelve she kept the night watch alone for the first time, and she wrote her own entry in a careful, round hand. Years later, when the light was automated and the keeper's house stood empty, she came back with the old logbook under her arm and read the last page aloud to the wind.";
const FIRST_SENTENCE = "The lighthouse keeper rose before dawn every morning to trim the wick and polish the great lens.";

test.describe.configure({ mode: "serial" });
test.skip(!LIVE, "Live provider check — run with BOS_E2E_LIVE_PROVIDER=wingman (see the header).");
test.setTimeout(240_000);

async function setProvider(request: APIRequestContext, patch: Record<string, unknown>): Promise<void> {
  const res = await request.patch("/api/agent/provider", { data: patch });
  expect(res.ok(), await res.text()).toBe(true);
}

/** Normalised token overlap: the share of the passage's words found, in order-insensitive multiset terms. */
function similarity(a: string, b: string): number {
  const words = (s: string) => s.toLowerCase().replace(/[^a-z' ]/g, " ").split(/\s+/).filter(Boolean);
  const pool = new Map<string, number>();
  for (const w of words(a)) pool.set(w, (pool.get(w) ?? 0) + 1);
  const target = words(b);
  let hits = 0;
  for (const w of target) {
    const n = pool.get(w) ?? 0;
    if (n > 0) {
      hits++;
      pool.set(w, n - 1);
    }
  }
  return hits / Math.max(target.length, words(a).length);
}

type RunEvent = { type: string; messageId?: string; delta?: string; reason?: string; error?: string; message?: { id: string; role: string; content?: string; error?: boolean } };

/** A run by a test-owned agent (no tools, no default prompt — nothing delegates,
 *  no other model is requested), read to the end of its event stream. */
async function continuedReply(request: APIRequestContext, label: string): Promise<void> {
  const created = await request.post("/api/assistant/agent", { data: { name: `Live continuation probe ${label} ${Date.now()}`, body: "You repeat text exactly as asked." } });
  expect(created.ok(), await created.text()).toBe(true);
  const { agent } = (await created.json()) as { agent: { id: string } };
  expect((await request.patch("/api/assistant/agent", { data: { agentId: agent.id, useDefaultPrompt: false } })).ok()).toBe(true);

  const conversationId = `c-056-live-${label}-${Date.now()}`;
  const started = await request.post("/api/assistant/runs", {
    data: { conversationId, agentId: agent.id, message: `Repeat the following passage exactly, word for word, and output nothing else. /no_think\n\n${PASSAGE}` },
  });
  expect(started.status(), await started.text()).toBe(201);
  const { runId } = (await started.json()) as { runId: string };

  const ndjson = await (await request.get(`/api/assistant/runs/${encodeURIComponent(runId)}/events?since=0`, { timeout: 200_000 })).text();
  const events = ndjson.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RunEvent);
  const finished = events.find((e) => e.type === "run_finished");
  expect(finished, `the run finished: ${JSON.stringify(finished)}`).toMatchObject({ reason: "completed" });

  const reply = events.filter((e) => e.type === "message" && e.message?.role === "assistant").at(-1)?.message;
  expect(reply?.error, "the reply is not an error card").toBeFalsy();
  const deltas = events.filter((e) => e.type === "text_delta" && e.messageId === reply!.id).map((e) => e.delta).join("");
  expect(reply!.content, "persisted content is exactly what was streamed").toBe(deltas);
  expect(events.filter((e) => e.type === "reply_continued" && e.messageId === reply!.id).length, "the reply was continued").toBeGreaterThan(0);
  expect(reply!.content!.split(FIRST_SENTENCE).length - 1, "no duplicated start").toBe(1);
  expect(similarity(reply!.content!, PASSAGE)).toBeGreaterThanOrEqual(0.9);
}

test("Messages API at the default budget (65,535): the provider test answers — F-1 is gone", async ({ request }) => {
  await setProvider(request, { ...ANTHROPIC, maxTokens: null, maxInputTokens: null, maxContinuations: null });
  const body = (await (await request.post("/api/agent/provider/test")).json()) as { ok: boolean; sample?: string; error?: string };
  expect(body.error).toBeUndefined();
  expect(body.ok).toBe(true);
  expect(body.sample?.trim()).toBeTruthy();
});

test("Messages API: a conversation title is generated", async ({ request }) => {
  const res = await request.post("/api/assistant/title", { data: { userMessage: "What's the weather like in Oslo today?", assistantMessage: "It is sunny and 18 degrees." } });
  expect(res.status(), await res.text()).toBe(200);
  expect(((await res.json()) as { title?: string }).title?.trim()).toBeTruthy();
});

test("Messages API: a compaction summary is formed", async ({ request }) => {
  // A context window just above the default output budget keeps the live tail
  // small, so the middle of sixteen turns forms a block of five.
  await setProvider(request, { maxInputTokens: 66_000 });
  const conv = `c-056-live-compaction-${Date.now()}`;
  const messages = [];
  for (let i = 0; i < 16; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `Question ${i}: what should I pack for a hiking day in the mountains?` });
    messages.push({ id: `a${i}`, role: "assistant", content: `Answer ${i}: water, a rain jacket, snacks, a map and sturdy boots.` });
  }
  const chats = path.join(suiteDataDir(process.env), "vfs", "Documents", "Chats");
  mkdirSync(chats, { recursive: true });
  writeFileSync(path.join(chats, `${conv}.json`), JSON.stringify({ id: conv, title: "Live compaction", agentId: "assistant", messages }));

  const formed = await request.post(`/api/compaction?conv=${encodeURIComponent(conv)}`, { timeout: 200_000 });
  expect(formed.ok(), await formed.text()).toBe(true);
  const view = (await (await request.get(`/api/compaction?conv=${encodeURIComponent(conv)}`)).json()) as { blocks?: { summary: string }[] };
  expect(view.blocks?.length ?? 0).toBeGreaterThanOrEqual(1);
  expect(view.blocks![0].summary.trim().length).toBeGreaterThan(20);
  await setProvider(request, { maxInputTokens: null });
});

test("Messages API: a reply cut at the budget is continued into one message", async ({ request }) => {
  await setProvider(request, { ...ANTHROPIC, maxTokens: CONTINUE_BUDGET, maxContinuations: 3 });
  await continuedReply(request, "messages");
});

test("Chat Completions (the user's daily configuration): a reply cut at the budget is continued into one message", async ({ request }) => {
  // `openai` at a host that is not OpenAI's: the default of 3 applies.
  await setProvider(request, { ...CHAT, maxTokens: CONTINUE_BUDGET, maxContinuations: null });
  await continuedReply(request, "chat");
  await setProvider(request, { maxTokens: null });
});
