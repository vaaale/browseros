// An app's voices, through the parent-frame broker (spec 066 US2 AS-1, US4,
// C-8, C-9; design ADR-9).
//
//   npm run test:unit -- tests/apps/voice-broker-voices.test.ts
//
// An app runs at an opaque origin and cannot fetch BOS's routes itself, so the
// broker relays — with the PARENT's `x-bos-app`, never an identity the frame
// names, so the server decides whose conversation and whose clone it is. The
// URLs are built from app input (a conversation id, an engine, a voice id), so
// they go through `confineUrl`: a `..` segment must not walk the relay onto
// another BOS route (057 M1). Reference bytes cross `postMessage` as an
// ArrayBuffer and are relayed as base64.

import { test, expect } from "@playwright/test";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";

type Seen = { url: string; method: string; headers: Record<string, string>; body?: unknown };
let seen: Seen[];
let answer: (s: Seen) => Response;
const original = globalThis.fetch;

test.beforeEach(() => {
  seen = [];
  answer = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const s: Seen = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    seen.push(s);
    return answer(s);
  }) as unknown as typeof fetch;
});
test.afterEach(() => {
  globalThis.fetch = original;
});

const target = { windowId: "w1", push: () => undefined };
const broker = () => getVoiceBroker("vb-app");

test("list-voices relays as the app, and never asks for usage", async () => {
  answer = () => new Response(JSON.stringify({ engines: [{ engine: "e", voices: [] }] }));
  expect(await broker().handle("voice:list-voices", { engine: "e", usage: true }, target)).toEqual({ engines: [{ engine: "e", voices: [] }] });
  expect(seen).toEqual([{ url: "/api/voice/voices?engine=e", method: "GET", headers: { "x-bos-app": "vb-app" } }]);
});

test("get/set-conversation-voice relay to the conversation's voice route as the app", async () => {
  const voice = { engine: "e", id: "v1" };
  answer = () => new Response(JSON.stringify({ voice: { ...voice, label: "V1", engineLabel: "E" } }));
  expect(await broker().handle("voice:set-conversation-voice", { conversationId: "app.vb-app.1", voice }, target)).toEqual({ voice: { ...voice, label: "V1", engineLabel: "E" } });
  expect(seen[0]).toEqual({
    url: "/api/assistant/conversations/app.vb-app.1/voice",
    method: "PUT",
    headers: { "x-bos-app": "vb-app", "content-type": "application/json" },
    body: { voice },
  });
  await broker().handle("voice:get-conversation-voice", { conversationId: "app.vb-app.1" }, target);
  expect(seen[1]).toMatchObject({ url: "/api/assistant/conversations/app.vb-app.1/voice", method: "GET", headers: { "x-bos-app": "vb-app" } });
  await broker().handle("voice:set-conversation-voice", { conversationId: "app.vb-app.1", voice: null }, target);
  expect(seen[2]!.body).toEqual({ voice: null });
});

test("create-voice relays the path, or the ArrayBuffer's bytes as base64", async () => {
  answer = () => new Response(JSON.stringify({ voice: { engine: "e", id: "mira", label: "Mira" } }));
  await broker().handle("voice:create-voice", { engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav" } }, target);
  expect(seen[0]).toMatchObject({ url: "/api/voice/voices", method: "POST", headers: { "x-bos-app": "vb-app" }, body: { engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav" } } });

  const bytes = new Uint8Array([82, 73, 70, 70, 0, 255]);
  expect(await broker().handle("voice:create-voice", { engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav", bytes: bytes.buffer, mimeType: "audio/wav" } }, target))
    .toEqual({ voice: { engine: "e", id: "mira", label: "Mira" } });
  expect(seen[1]!.body).toEqual({ engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav", bytes: Buffer.from(bytes).toString("base64"), mimeType: "audio/wav" } });
});

test("delete-voice relays to the voice's own route as the app", async () => {
  await broker().handle("voice:delete-voice", { engine: "higgs-tts", id: "mira" }, target);
  expect(seen).toEqual([{ url: "/api/voice/voices/higgs-tts/mira", method: "DELETE", headers: { "x-bos-app": "vb-app" } }]);
});

test("a `..` conversation id, engine or voice id is refused before anything is fetched (confineUrl)", async () => {
  await expect(broker().handle("voice:get-conversation-voice", { conversationId: ".." }, target)).rejects.toThrow(/outside its target|plain path segment/);
  await expect(broker().handle("voice:delete-voice", { engine: "..", id: "x" }, target)).rejects.toThrow(/plain path segment/);
  await expect(broker().handle("voice:delete-voice", { engine: "e", id: "../../assistant/runs" }, target)).rejects.toThrow(/plain path segment/);
  expect(seen).toEqual([]);
});

test("a refusal reaches the app with the server's own message", async () => {
  answer = () => new Response(JSON.stringify({ error: "the reference is 2.1 s long; it needs at least 3 s." }), { status: 422 });
  await expect(broker().handle("voice:create-voice", { engine: "e", label: "M", transcript: "t", audio: { path: "/r.wav" } }, target)).rejects.toThrow(
    "the reference is 2.1 s long; it needs at least 3 s.",
  );
});

// ── 067: what Settings → Voice speaks with (FR-006, ADR-7) ──────────────────
// An app draws "None — Settings → Voice decides (Higgs TTS · en_woman)"; it
// could not learn the global engine at all.

test("get-settings-voice relays to the settings route as the app and answers what Settings → Voice speaks with", async () => {
  const settings = { engine: "higgs-tts", engineLabel: "Higgs TTS", voice: { id: "en_woman", label: "en_woman" }, cues: ["laugh"] };
  answer = () => new Response(JSON.stringify({ settings }));
  expect(await broker().handle("voice:get-settings-voice", {}, target)).toEqual({ settings });
  expect(seen).toEqual([{ url: "/api/voice/voices/settings", method: "GET", headers: { "x-bos-app": "vb-app" } }]);
});

test("list-voices still answers the engines alone — each with its cues — beside the library's new settings", async () => {
  const engines = [{ engine: "kokoro", voices: [], cues: [] }];
  answer = () => new Response(JSON.stringify({ engines, settings: { engine: "kokoro", engineLabel: "Kokoro", voice: null, cues: [] } }));
  expect(await broker().handle("voice:list-voices", {}, target)).toEqual({ engines });
});
