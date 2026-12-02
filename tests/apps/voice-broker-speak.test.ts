// An app may have a reply of its OWN conversation spoken again (061 FR-018 –
// FR-021, amended 2026-10-26): role-play's Play button.
//
//   npm run test:unit -- tests/apps/voice-broker-speak.test.ts
//
// REPRODUCTION. Before this, an app could have a reply spoken only as its run
// wrote it (`startRun({ speak: true })`); 061 C-1 left "read this again" for
// later. `__bos.voice.speak({ conversationId, messageId })` names a STORED
// reply, so what is heard is the reply itself — its text and the cues its run
// separated from it — in the conversation's voice, never text the app makes
// up. The broker reads both over `fetch` as the app (`x-bos-app`, the
// parent's id), so the conversation route's owner check (059) is the ONE gate.
//
// The broker's `fetch` is dispatched to the REAL route handlers, over a temp
// data dir: a stub answering `{ messages }` would prove only that the broker
// reads the shape the stub was written with — not that the route hands an app
// its reply's cues, nor that it refuses another owner's conversation.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "./_item-fixture";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";
import { _setDesktopSpeechForTests } from "../../src/lib/voice/client/desktop-speech";
import type { RunSnapshot, SpeakRequest } from "../../src/lib/voice/client/speech-controller";
import { GET as getMessages } from "../../src/app/api/assistant/conversations/[conversationId]/messages/route";
import { GET as getVoice } from "../../src/app/api/assistant/conversations/[conversationId]/voice/route";
import { createConversation, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { setConversationVoice } from "../../src/lib/voice/conversation-voice";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ENGINE = `vbs-${process.pid}`;
const APP = "vbs-app";
const target = { windowId: "w1", push: () => undefined };

const spoken: SpeakRequest[] = [];
const fetched: { url: string; headers: Record<string, string> }[] = [];
const original = globalThis.fetch;
let env: ReturnType<typeof useTestDataDir>;

/** The broker's same-origin fetch, answered by the routes themselves. */
async function routes(input: unknown, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  fetched.push({ url, headers });
  const m = /^\/api\/assistant\/conversations\/([^/]+)\/(messages|voice)$/.exec(url);
  if (!m) throw new Error(`unrouted fetch: ${url}`);
  const conversationId = decodeURIComponent(m[1]!);
  const req = new NextRequest(`http://localhost${url}`, { method: init?.method ?? "GET", headers });
  const ctx = { params: Promise.resolve({ conversationId }) };
  return m[2] === "messages" ? getMessages(req, ctx) : getVoice(req, ctx);
}

test.beforeEach(() => {
  env = useTestDataDir("voice-broker-speak");
  spoken.length = 0;
  fetched.length = 0;
  registerVoiceEngine({ id: ENGINE, displayName: "Engine S", speak: async () => ({ durationMs: 0 }), interrupt: async () => {}, voiceParams: [] });
  _setDesktopSpeechForTests({
    speak: (r) => void spoken.push(r as SpeakRequest),
    stopAll: () => undefined,
    stopCaller: () => undefined,
    onState: (_c, cb) => {
      cb({ speaking: false });
      return () => undefined;
    },
  });
  globalThis.fetch = routes as unknown as typeof fetch;
});
test.afterEach(async () => {
  globalThis.fetch = original;
  _setDesktopSpeechForTests(undefined);
  unregisterVoiceEngine(ENGINE);
  await env.cleanup();
});

const CUES = [{ at: 7, name: "laugh" }, { at: 21, name: "whisper", value: "soft" }];
const TURN: ChatMessage[] = [
  { id: "u1", role: "user", content: "Open it." },
  { id: "a1", role: "assistant", content: "\"It's from your mother,\" she whispers.", cues: CUES },
  { id: "u2", role: "user", content: "And?" },
  { id: "a2", role: "assistant", content: "   " },
];

/** An app-owned conversation holding TURN, with a voice of its own. */
async function appChat(): Promise<string> {
  const owner = await installConversationOwner(APP);
  const id = owner.conversationId();
  await saveConversationMessages(id, "roleplay", TURN);
  await setConversationVoice(id, { engine: ENGINE, id: "mara" }, { item: APP });
  return id;
}

async function snapshotOf(r: SpeakRequest): Promise<RunSnapshot> {
  return new Promise((resolve) => {
    const off = r.source.subscribe((s) => {
      resolve(s);
      queueMicrotask(off);
    });
  });
}

test("a stored reply is spoken again: its text and its cues, in the conversation's voice, as the app's speech, no claim", async () => {
  const id = await appChat();
  expect(await getVoiceBroker(APP).handle("voice:speak", { conversationId: id, messageId: "a1" }, target)).toEqual({ ok: true });

  expect(fetched.every((f) => f.headers["x-bos-app"] === APP), "read AS THE APP — the parent's id").toBe(true);
  expect(spoken).toHaveLength(1);
  const r = spoken[0]!;
  expect(r.claimId, "a replay is not a run: nothing on the server waits on it").toBeNull();
  expect(r.caller).toEqual({ item: APP });
  expect(r.voice).toMatchObject({ engine: ENGINE, id: "mara" });
  expect(r.runId).toMatch(/^replay:/);
  expect(r.speak, "the user's Speak setting decides, as for the reply's run").toBeUndefined();
  const snap = await snapshotOf(r);
  expect(snap.ended).toBe(true);
  expect(snap.messages).toEqual([{ id: "a1", text: "\"It's from your mother,\" she whispers.", cues: CUES, final: true }]);
});

test("each replay is a job of its own, so a reply can be played twice", async () => {
  const id = await appChat();
  await getVoiceBroker(APP).handle("voice:speak", { conversationId: id, messageId: "a1" }, target);
  await getVoiceBroker(APP).handle("voice:speak", { conversationId: id, messageId: "a1" }, target);
  expect(spoken).toHaveLength(2);
  expect(spoken[0]!.runId).not.toBe(spoken[1]!.runId);
});

test("a conversation with no voice of its own is replayed in the global voice", async () => {
  const owner = await installConversationOwner(APP);
  const id = owner.conversationId();
  await saveConversationMessages(id, "roleplay", TURN);
  await getVoiceBroker(APP).handle("voice:speak", { conversationId: id, messageId: "a1" }, target);
  expect(spoken[0]!.voice).toBeNull();
});

test("another owner's conversation is refused with the route's message, and nothing is queued", async () => {
  await installConversationOwner(APP);
  const bos = await createConversation("bos", { agentId: "assistant" });
  await saveConversationMessages(bos, "assistant", TURN);
  const other = (await installConversationOwner("vbs-other")).conversationId();
  await saveConversationMessages(other, "roleplay", TURN);
  await expect(getVoiceBroker(APP).handle("voice:speak", { conversationId: bos, messageId: "a1" }, target)).rejects.toThrow(/belongs to .* cannot be addressed by item "vbs-app"/);
  await expect(getVoiceBroker(APP).handle("voice:speak", { conversationId: other, messageId: "a1" }, target)).rejects.toThrow(/belongs to .* cannot be addressed by item "vbs-app"/);
  expect(spoken).toEqual([]);
});

test("refused by name before anything is queued: no such message, not a reply, nothing to say, missing ids", async () => {
  const id = await appChat();
  const speak = (params: Record<string, unknown>) => getVoiceBroker(APP).handle("voice:speak", params, target);
  await expect(speak({ conversationId: id, messageId: "nope" })).rejects.toThrow(`no message nope in conversation ${id}`);
  await expect(speak({ conversationId: id, messageId: "u1" })).rejects.toThrow("message u1 is not a reply");
  await expect(speak({ conversationId: id, messageId: "a2" })).rejects.toThrow("message a2 has nothing to say");
  await expect(speak({ conversationId: id })).rejects.toThrow("messageId is required");
  await expect(speak({ messageId: "a1" })).rejects.toThrow("conversationId is required");
  await expect(speak({ conversationId: "..", messageId: "a1" })).rejects.toThrow(/outside its target|plain path segment/);
  expect(spoken).toEqual([]);
});
