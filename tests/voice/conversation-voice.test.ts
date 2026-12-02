// A conversation's voice — ONE setter, behind the route and the item SDK
// (spec 066 US2, FR-001, FR-002a, FR-003, C-1; design ADR-3).
//
//   npm run test:unit -- tests/voice/conversation-voice.test.ts
//
// Before 066 a conversation's metadata was free-form: the item SDK forwarded
// `patchMeta` and `create({ meta })` unchecked (`item-conversations.ts`), so a
// "voice" written there would be any value at all — an engine that is not
// installed, an id the engine has never heard of, a parameter it does not
// take — and nothing would say so until the reply was not spoken. Now the
// voice is the `voice` key, reserved like `alternatives` (064), and written
// only by `setConversationVoice`, which checks it against its engine.
//
// Driven through PUT/GET /api/assistant/conversations/[id]/voice — with and
// without the broker's `x-bos-app` — and through an installed item's
// `sdk.conversations`.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "fs";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { GET, PUT } from "../../src/app/api/assistant/conversations/[conversationId]/voice/route";
import { createConversation, readConversationFile, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const A = `cv-a-${process.pid}`; // lists v1, v2; declares speed
const P = `cv-p-${process.pid}`; // takes a voice, no list
const N = `cv-n-${process.pid}`; // takes no voice
let listing: () => Promise<{ id: string; label: string }[]>;
let env: ReturnType<typeof useTestDataDir>;

const engine = (id: string, extra: Partial<VoiceEnginePlugin>): VoiceEnginePlugin => ({
  id,
  displayName: `Engine ${id.split("-")[1]!.toUpperCase()}`,
  speak: async () => ({ durationMs: 0 }),
  interrupt: async () => {},
  ...extra,
});

test.beforeEach(() => {
  env = useTestDataDir("conversation-voice");
  listing = async () => [{ id: "v1", label: "Voice One" }, { id: "v2", label: "Voice Two" }];
  registerVoiceEngine(engine(A, { voiceParams: [{ name: "speed", type: "number", min: 0.5, max: 2 }], voices: () => listing() }));
  registerVoiceEngine(engine(P, { voiceParams: [] }));
  registerVoiceEngine(engine(N, {}));
});
test.afterEach(async () => {
  for (const id of [A, P, N]) unregisterVoiceEngine(id);
  await env.cleanup();
});

const ctx = (conversationId: string) => ({ params: Promise.resolve({ conversationId }) });
function req(method: "GET" | "PUT", conversationId: string, body?: unknown, app?: string) {
  return new NextRequest(`http://localhost/api/assistant/conversations/${conversationId}/voice`, {
    method,
    headers: app ? { "x-bos-app": app } : {},
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function put(conversationId: string, voice: unknown, app?: string) {
  const res = await PUT(req("PUT", conversationId, { voice }, app), ctx(conversationId));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function get(conversationId: string, app?: string) {
  const res = await GET(req("GET", conversationId, undefined, app), ctx(conversationId));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const bosChat = () => createConversation("bos", { agentId: "assistant" });

test("set then get round-trips, with core's label snapshots — not the caller's", async () => {
  const id = await bosChat();
  const set = await put(id, { engine: A, id: "v2", params: { speed: 1.1 }, label: "Forged", engineLabel: "Forged engine" });
  expect(set.status).toBe(200);
  const stored = { engine: A, id: "v2", params: { speed: 1.1 }, label: "Voice Two", engineLabel: "Engine A" };
  expect(set.body.voice).toEqual(stored);
  expect((await get(id)).body).toEqual({ voice: stored });
  expect((await readConversationFile(id))?.voice).toEqual(stored);
});

test("a conversation with no voice reads null; null clears the key", async () => {
  const id = await bosChat();
  expect((await get(id)).body).toEqual({ voice: null });
  await put(id, { engine: P, id: "anything" });
  expect((await get(id)).body.voice).toEqual({ engine: P, id: "anything", label: "anything", engineLabel: "Engine P" });
  expect((await put(id, null)).body).toEqual({ voice: null });
  expect(Object.keys((await readConversationFile(id)) ?? {})).not.toContain("voice");
});

test("another owner's conversation is refused 403, both ways", async () => {
  const { conversationId } = await installConversationOwner("cv-owner");
  const theirs = await makeItemConversations("cv-owner").create();
  const bos = await bosChat();
  expect((await put(theirs, { engine: A, id: "v1" })).status).toBe(403);
  expect((await get(theirs)).status).toBe(403);
  expect((await put(bos, { engine: A, id: "v1" }, "cv-owner")).status).toBe(403);
  expect((await put(theirs, { engine: A, id: "v1" }, "cv-owner")).status).toBe(200);
  void conversationId;
});

test("each refusal names what it refuses", async () => {
  const id = await bosChat();
  const cases: [unknown, RegExp][] = [
    [{ engine: "no-such-engine", id: "v1" }, /"no-such-engine".*not installed/],
    [{ engine: N, id: "v1" }, new RegExp(`Engine N.*takes no per-conversation voice`)],
    [{ engine: A, id: "v9" }, /"v9".*Engine A.*v1, v2/],
    [{ engine: A, id: "v1", params: { speed: 7 } }, /speed.*0\.5.*2/],
    [{ engine: P, id: "x", params: { speed: 1 } }, /"speed".*declares no voice parameters/],
    [{ id: "v1" }, /voice\.engine/],
  ];
  for (const [voice, why] of cases) {
    const res = await put(id, voice);
    expect(res.status, JSON.stringify(voice)).toBe(400);
    expect(String(res.body.error)).toMatch(why);
  }
  expect((await readConversationFile(id))?.voice).toBeUndefined();
});

test("a listing that fails refuses with the engine's own error", async () => {
  const id = await bosChat();
  listing = async () => {
    throw new Error("the voice server is down");
  };
  const res = await put(id, { engine: A, id: "v1" });
  expect(res.status).toBe(502);
  expect(String(res.body.error)).toMatch(/cannot check.*v1.*the voice server is down/);
});

test("a conversation that does not exist is 404; a malformed body 400", async () => {
  expect((await put("c-not-there", { engine: A, id: "v1" })).status).toBe(404);
  const id = await bosChat();
  const res = await PUT(new NextRequest(`http://localhost/x`, { method: "PUT", body: "{not json" }), ctx(id));
  expect(res.status).toBe(400);
  expect((await put(id, undefined)).status).toBe(400);
});

test("a damaged voice in the file throws, naming the conversation", async () => {
  await installConversationOwner("cv-damaged");
  const id = await makeItemConversations("cv-damaged").create();
  const loc = await conversationLocation(id);
  const raw = JSON.parse(readFileSync(loc.path, "utf8"));
  writeFileSync(loc.path, JSON.stringify({ ...raw, voice: { engine: 7 } }));
  const res = await get(id, "cv-damaged");
  expect(res.status).toBe(500);
  expect(String(res.body.error)).toContain(id);
  await expect(makeItemConversations("cv-damaged").getVoice(id)).rejects.toThrow(/voice\.engine/);
});

test("the item SDK: setVoice/getVoice round-trip; patchMeta({ voice }) and create({ meta: { voice } }) are refused naming setVoice", async () => {
  await installConversationOwner("cv-item");
  const api = makeItemConversations("cv-item");
  const id = await api.create({ meta: { title: "Act One" } });
  expect(await api.setVoice(id, { engine: A, id: "v1" })).toEqual({ engine: A, id: "v1", label: "Voice One", engineLabel: "Engine A" });
  expect((await api.getVoice(id))?.id).toBe("v1");

  await expect(api.patchMeta(id, { voice: { engine: A, id: "v2" } })).rejects.toThrow(/voice.*setVoice/);
  await expect(api.create({ meta: { voice: { engine: A, id: "v2" } } })).rejects.toThrow(/voice.*setVoice/);
  expect((await api.getVoice(id))?.id).toBe("v1");
  // Other metadata still patches.
  await api.patchMeta(id, { title: "Act Two" });
  expect((await readConversationFile(id))?.title).toBe("Act Two");

  await expect(makeItemConversations("cv-other").setVoice(id, null)).rejects.toThrow(/belongs to/);
});

test("a run's transcript save keeps the voice", async () => {
  const id = await bosChat();
  await put(id, { engine: A, id: "v1" });
  await saveConversationMessages(id, "assistant", [{ id: "m1", role: "user", content: "hi" }] as never);
  expect(((await readConversationFile(id))?.voice as { id: string }).id).toBe("v1");
});

// 070 FR-018, FR-019 (design D-10): a parameter's EARLIER form. higgs-tts's
// speed was a number and is five steps now; conversation files written before
// hold `speed: 1.15`. `setConversationVoice` refused it with
// `checkVoiceParams` ("must be one of very slow, …, not 1.15"), and the
// library answered it raw, so the picker showed "engine default".
const S = `cv-s-${process.pid}`;
const STEPPED: VoiceEnginePlugin = engine(S, {
  voiceParams: [{
    name: "speed", type: "choice", values: ["very slow", "slow", "normal", "fast", "very fast"],
    earlier: { type: "number", min: 0.25, max: 4, map: [{ below: 0.75, value: "very slow" }, { below: 0.95, value: "slow" }, { upTo: 1.1, value: "normal" }, { upTo: 1.3, value: "fast" }, { value: "very fast" }] },
  }],
  voices: async () => [{ id: "mira", label: "Mira" }],
});

test("070: a voice set in its earlier form is accepted and stored in today's form (FR-019)", async () => {
  registerVoiceEngine(STEPPED);
  try {
    const id = await bosChat();
    const set = await put(id, { engine: S, id: "mira", params: { speed: 1.15 } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect((await readConversationFile(id))?.voice).toMatchObject({ engine: S, id: "mira", params: { speed: "fast" } });
    expect((await put(id, { engine: S, id: "mira", params: { speed: 9 } })).status).toBe(400);
  } finally {
    unregisterVoiceEngine(S);
  }
});

test("070: a conversation file holding the earlier form is answered in today's form — and the file is not rewritten (FR-018)", async () => {
  registerVoiceEngine(STEPPED);
  try {
    await installConversationOwner("cv-earlier");
    const id = await makeItemConversations("cv-earlier").create();
    const loc = await conversationLocation(id);
    const raw = JSON.parse(readFileSync(loc.path, "utf8"));
    const old = { engine: S, id: "mira", params: { speed: 1.15 }, label: "Mira", engineLabel: "Engine S" };
    writeFileSync(loc.path, JSON.stringify({ ...raw, voice: old }));
    expect((await get(id, "cv-earlier")).body.voice).toEqual({ ...old, params: { speed: "fast" } });
    expect(await makeItemConversations("cv-earlier").getVoice(id)).toEqual({ ...old, params: { speed: "fast" } });
    expect(JSON.parse(readFileSync(loc.path, "utf8")).voice, "read, never rewritten").toEqual(old);
  } finally {
    unregisterVoiceEngine(S);
  }
});
