// The voice library — list, clone, delete (spec 066 US2, US4, FR-002,
// FR-009 – FR-011, FR-013, C-5, C-9; design ADR-8).
//
//   npm run test:unit -- tests/voice/voices-route.test.ts
//
// Before 066, `GET /api/voice/voices` listed ONE engine's voices — OmniVoice's
// aliases and server profiles — and nothing could clone or delete one. The
// higgs-tts item kept its own route for its own server. Now one library lists
// every engine that takes a voice, clones through any engine that declares
// `createVoice` — the engine gets BYTES, never a path, and bytes are saved to
// the VFS first (C-5) — and deletes only where the engine can (C-9).
//
// Stub engines in-process, a test data dir for the VFS and canonical data.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { GET, POST } from "../../src/app/api/voice/voices/route";
import { DELETE } from "../../src/app/api/voice/voices/[engine]/[id]/route";
import * as vfs from "../../src/os/vfs";
import { canonicalDataDir } from "../../src/os/data-dir";
import { createConversation } from "../../src/lib/assistant/conversation-store";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { setConversationVoice } from "../../src/lib/voice/conversation-voice";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";

const E = `lib-e-${process.pid}`; // lists, clones, deletes
const F = `lib-f-${process.pid}`; // its voices() fails
const G = `lib-g-${process.pid}`; // takes a voice; no list, no cloning
const N = `lib-n-${process.pid}`; // takes no voice
const MB = 1024 * 1024;

let env: ReturnType<typeof useTestDataDir>;
let made: { id: string; label: string }[];
let got: Record<string, unknown>[];
let refusal: string | null;
let fileAtCall: boolean[];
let deleted: string[];

test.beforeEach(() => {
  env = useTestDataDir("voices-route");
  made = [{ id: "stock", label: "Stock voice" }];
  got = [];
  refusal = null;
  fileAtCall = [];
  deleted = [];
  registerVoiceEngine({
    id: E,
    displayName: "Engine E",
    voiceParams: [{ name: "speed", type: "number", min: 0.5, max: 2 }],
    voices: async () => made.map((v, i) => ({ ...v, ...(i === 0 ? { default: true as const } : {}) })),
    async createVoice(ref) {
      got.push({ ...ref });
      fileAtCall.push(existsSync(join(env.dir, "vfs", "Characters", "Mira", "voice.wav")));
      if (refusal) throw new Error(refusal);
      const id = ref.label.toLowerCase().replace(/\W+/g, "-");
      made.push({ id, label: ref.label });
      return { id, label: ref.label };
    },
    async deleteVoice(id) {
      deleted.push(id);
      made = made.filter((v) => v.id !== id);
    },
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
  });
  registerVoiceEngine({ id: F, displayName: "Engine F", voiceParams: [], voices: async () => { throw new Error("F's server is down"); }, speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  registerVoiceEngine({ id: G, displayName: "Engine G", voiceParams: [], speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  registerVoiceEngine({ id: N, displayName: "Engine N", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
});
test.afterEach(async () => {
  for (const id of [E, F, G, N]) unregisterVoiceEngine(id);
  await env.cleanup();
});

const headers = (app?: string): Record<string, string> => (app ? { "x-bos-app": app } : {});
async function list(query = "", app?: string) {
  const res = await GET(new NextRequest(`http://localhost/api/voice/voices${query}`, { headers: headers(app) }));
  return { status: res.status, body: (await res.json()) as { engines: Record<string, unknown>[]; error?: string } };
}
async function clone(body: Record<string, unknown>, app?: string) {
  const res = await POST(new NextRequest("http://localhost/api/voice/voices", { method: "POST", headers: headers(app), body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function remove(engine: string, id: string, app?: string) {
  const res = await DELETE(new NextRequest(`http://localhost/api/voice/voices/${engine}/${id}`, { method: "DELETE", headers: headers(app) }), {
    params: Promise.resolve({ engine, id }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const entry = (engines: Record<string, unknown>[], id: string) => engines.find((e) => e.engine === id) as Record<string, unknown> | undefined;
const wav = (bytes: number) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(bytes - 4, 7)]);
const recordFile = () => join(canonicalDataDir(), "voice", "cloned-voices.json");

test("listing: every engine that takes a voice, with its params and what it can do — one engine down carries its own error", async () => {
  const { status, body } = await list();
  expect(status).toBe(200);
  expect(entry(body.engines, E)).toMatchObject({
    displayName: "Engine E",
    params: [{ name: "speed", type: "number", min: 0.5, max: 2 }],
    canList: true, canClone: true, canDelete: true,
    voices: [{ id: "stock", label: "Stock voice", default: true }],
  });
  expect(entry(body.engines, F)).toMatchObject({ canList: true, error: "F's server is down" });
  expect(entry(body.engines, F)?.voices).toBeUndefined();
  expect(entry(body.engines, G)).toMatchObject({ canList: false, canClone: false, canDelete: false });
  expect(entry(body.engines, N), "an engine that takes no voice has none to offer").toBeUndefined();
  expect((await list(`?engine=${G}`)).body.engines.map((e) => e.engine)).toEqual([G]);
});

test("clone from a VFS path: the engine gets those BYTES and their type — never a path — and the clone lists, marked with its reference", async () => {
  await vfs.writeBuffer("/Characters/Mira/voice.wav", wav(4096));
  const res = await clone({ engine: E, label: "Mira", transcript: "I never said I'd stay.", audio: { path: "/Characters/Mira/voice.wav" } });
  expect(res.status, String(res.body.error)).toBe(200);
  expect(res.body.voice).toEqual({ engine: E, id: "mira", label: "Mira" });
  expect(Object.keys(got[0]!).sort()).toEqual(["audio", "label", "mimeType", "transcript"]);
  expect(Buffer.from(got[0]!.audio as Uint8Array).equals(wav(4096))).toBe(true);
  expect(got[0]).toMatchObject({ mimeType: "audio/wav", transcript: "I never said I'd stay.", label: "Mira" });

  const listed = entry((await list()).body.engines, E)!.voices as Record<string, unknown>[];
  expect(listed.find((v) => v.id === "mira")).toMatchObject({ cloned: true, reference: "/Characters/Mira/voice.wav" });
  const record = JSON.parse(readFileSync(recordFile(), "utf8"));
  expect(record).toMatchObject({ version: 1, voices: [{ engine: E, id: "mira", label: "Mira", reference: "/Characters/Mira/voice.wav", createdBy: "bos" }] });
  expect(typeof record.voices[0].createdAt).toBe("number");
});

test("clone from bytes: they are saved to the VFS path BEFORE the engine is called (C-5)", async () => {
  const bytes = wav(2048);
  const res = await clone({ engine: E, label: "Mira", transcript: "Hello.", audio: { path: "/Characters/Mira/voice.wav", bytes: bytes.toString("base64"), mimeType: "audio/wav" } });
  expect(res.status, String(res.body.error)).toBe(200);
  expect(fileAtCall).toEqual([true]);
  expect((await vfs.readBuffer("/Characters/Mira/voice.wav")).equals(bytes)).toBe(true);
});

test("too large, an unknown type, a type that contradicts the file, no transcript — each refused by name, nothing written", async () => {
  const big = await clone({ engine: E, label: "Big", transcript: "x", audio: { path: "/v/big.wav", bytes: Buffer.alloc(10 * MB + 1).toString("base64") } });
  expect(big.status).toBe(413);
  expect(String(big.body.error)).toMatch(/10 MB/);
  const odd = await clone({ engine: E, label: "Odd", transcript: "x", audio: { path: "/v/odd.txt", bytes: "AAAA" } });
  expect(odd.status).toBe(400);
  expect(String(odd.body.error)).toMatch(/\.txt.*\.wav, \.mp3, \.flac, \.ogg, \.webm/);
  const mismatch = await clone({ engine: E, label: "M", transcript: "x", audio: { path: "/v/m.wav", bytes: "AAAA", mimeType: "audio/mpeg" } });
  expect(mismatch.status).toBe(400);
  expect(String(mismatch.body.error)).toMatch(/audio\/mpeg.*audio\/wav/);
  const silent = await clone({ engine: E, label: "S", transcript: " ", audio: { path: "/v/s.wav", bytes: "AAAA" } });
  expect(silent.status).toBe(400);
  expect(String(silent.body.error)).toMatch(/transcript/);
  expect(got).toEqual([]);
  expect(existsSync(join(env.dir, "vfs", "v"))).toBe(false);
});

test("an engine that cannot clone is refused naming it (US4 AS-3); the engine's own refusal is answered word for word (AS-4)", async () => {
  await vfs.writeBuffer("/r.wav", wav(64));
  const cannot = await clone({ engine: G, label: "X", transcript: "x", audio: { path: "/r.wav" } });
  expect(cannot.status).toBe(422);
  expect(String(cannot.body.error)).toMatch(/Engine G cannot clone a voice/);

  refusal = "the reference is 2.1 s long; it needs at least 3 s.";
  const refused = await clone({ engine: E, label: "X", transcript: "x", audio: { path: "/r.wav" } });
  expect(refused.status).toBe(422);
  expect(refused.body.error).toBe("the reference is 2.1 s long; it needs at least 3 s.");
  expect(existsSync(recordFile())).toBe(false);
});

test("a damaged clone record is an error naming the file — never 'no clones'", async () => {
  mkdirSync(join(canonicalDataDir(), "voice"), { recursive: true });
  writeFileSync(recordFile(), "{ not json");
  const res = await list();
  expect(res.status).toBe(500);
  expect(String(res.body.error)).toMatch(/cloned-voices\.json/);
});

test("delete: the engine's voice and the record go; an app may delete only its own clone (C-9); Settings any", async () => {
  await installConversationOwner("lib-app");
  await installConversationOwner("lib-other");
  await vfs.writeBuffer("/r.wav", wav(64));
  await clone({ engine: E, label: "Mine", transcript: "x", audio: { path: "/r.wav" } }, "lib-app");
  await clone({ engine: E, label: "Theirs", transcript: "x", audio: { path: "/r.wav" } }, "lib-other");

  const refused = await remove(E, "theirs", "lib-app");
  expect(refused.status).toBe(403);
  expect(String(refused.body.error), "an app is not told who did clone it").toBe('the voice "theirs" was not cloned by this app; an app may delete only a voice it cloned');
  expect((await remove(E, "mine", "lib-app")).status).toBe(200);
  expect((await remove(E, "theirs")).status).toBe(200);
  expect(deleted).toEqual(["mine", "theirs"]);
  expect(JSON.parse(readFileSync(recordFile(), "utf8")).voices).toEqual([]);

  const stock = await remove(E, "stock");
  expect(stock.status).toBe(400);
  expect(String(stock.body.error)).toMatch(/"stock".*not a cloned voice/);
});

test("delete where the engine cannot is refused naming it (C-9)", async () => {
  const res = await remove(G, "x");
  expect(res.status).toBe(422);
  expect(String(res.body.error)).toMatch(/Engine G cannot delete a voice/);
});

test("?usage=1 counts BOS and item conversations for Settings, is refused to an app, and fails when a conversation cannot be read", async () => {
  await installConversationOwner("lib-usage");
  const bos = await createConversation("bos", { agentId: "assistant" });
  const item = await makeItemConversations("lib-usage").create();
  await setConversationVoice(bos, { engine: E, id: "stock" }, "bos");
  await setConversationVoice(item, { engine: E, id: "stock" }, { item: "lib-usage" });

  const res = await list("?usage=1");
  expect(res.status).toBe(200);
  expect((entry(res.body.engines, E)!.voices as Record<string, unknown>[])[0]).toMatchObject({ id: "stock", usage: 2 });
  expect((entry((await list()).body.engines, E)!.voices as Record<string, unknown>[])[0]!.usage).toBeUndefined();

  const app = await list("?usage=1", "lib-usage");
  expect(app.status).toBe(403);

  writeFileSync((await conversationLocation(item)).path, "{ damaged");
  const broken = await list("?usage=1");
  expect(broken.status).toBe(500);
  expect(String(broken.body.error)).toContain(item);
});

test("a clone is listed — and snapshotted on a conversation — under the name it was given, even when the engine lists only its id", async () => {
  // higgs-tts lists a server voice by its id ("mira"); the name the user gave
  // ("Mira") is core's, in the clone record.
  const realVoices = made;
  await vfs.writeBuffer("/r.wav", wav(64));
  await clone({ engine: E, label: "Mira", transcript: "x", audio: { path: "/r.wav" } });
  made = realVoices.map((v) => ({ id: v.id, label: v.id }));
  const listed = entry((await list()).body.engines, E)!.voices as Record<string, unknown>[];
  expect(listed.find((v) => v.id === "mira")?.label).toBe("Mira");
  const conversationId = await createConversation("bos", { agentId: "assistant" });
  expect((await setConversationVoice(conversationId, { engine: E, id: "mira" }, "bos"))?.label).toBe("Mira");
});

// ── 067: what a picker needs — each engine's cues, and Settings → Voice's voice ──
// (FR-005, FR-006, US4; design ADR-7). Role-play draws "Kokoro has no
// expressive cues" under a voice of such an engine (G-4), and "None — Settings
// → Voice decides (Higgs TTS · en_woman)" (G-5). The library said neither: no
// cue field, and nothing told an app the global engine — core's own picker
// derived it in the browser from config.ttsProvider.

import { GET as GET_SETTINGS } from "../../src/app/api/voice/voices/settings/route";
import { saveVoiceConfig } from "../../src/lib/voice/config";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const A = `cue-a-${process.pid}`; // cues, taught for any voice
const B = `cue-b-${process.pid}`; // cues, taught for NO voice — the OmniVoice shape
const C = `cue-c-${process.pid}`; // no voiceParams: the global engine, cues taught without a voice
const D = `cue-d-${process.pid}`; // its instructions throw
const CUES = [{ name: "laugh", kind: "positional" as const }, { name: "sigh", kind: "positional" as const }];
const base = { speak: async () => ({ durationMs: 0 }), interrupt: async () => {} };
const cueEngines: VoiceEnginePlugin[] = [
  { id: A, displayName: "Engine A", voiceParams: [], cues: CUES, voices: async () => [{ id: "a1", label: "A One", default: true }, { id: "a2", label: "A Two" }], promptInstructions: () => "Use [laugh] and [sigh].", ...base },
  { id: B, displayName: "Engine B", voiceParams: [], cues: CUES, voices: async () => [{ id: "b1", label: "B One" }], promptInstructions: (_c, voice) => (voice ? "" : "Use [laugh]."), ...base },
  { id: C, displayName: "Engine C", cues: CUES, promptInstructions: (_c, voice) => (voice ? "" : "Use [laugh] and [sigh]."), ...base },
  { id: D, displayName: "Engine D", voiceParams: [], cues: CUES, promptInstructions: () => { throw new Error("D's cue table is missing"); }, ...base },
];

async function settingsOf(app?: string) {
  const res = await GET_SETTINGS(new NextRequest("http://localhost/api/voice/voices/settings", { headers: headers(app) }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { settings: Record<string, unknown> }).settings;
}

test.describe("067 cues and settings", () => {
  test.beforeEach(() => {
    for (const e of cueEngines) registerVoiceEngine(e);
  });
  test.afterEach(() => {
    for (const e of cueEngines) unregisterVoiceEngine(e.id);
  });

  test("each engine says the cues a voice of it is spoken with — none where its voices are taught none; a throw is its error", async () => {
    await saveVoiceConfig({ ttsProvider: C });
    const { body } = await list();
    expect(entry(body.engines, A)?.cues).toEqual(["laugh", "sigh"]);
    expect(entry(body.engines, B)?.cues, "declared, but never taught to a voice of it").toEqual([]);
    expect(entry(body.engines, D)?.cues).toBeUndefined();
    expect(String(entry(body.engines, D)?.error)).toContain("D's cue table is missing");
    expect(entry(body.engines, G)?.cues, "an engine with no cues has none").toEqual([]);
  });

  test("settings names the global engine — with no voice list, no voice — and the cues the global voice is taught", async () => {
    await saveVoiceConfig({ ttsProvider: C });
    const { body } = await list();
    const expected = { engine: C, engineLabel: "Engine C", voice: null, cues: ["laugh", "sigh"] };
    expect((body as unknown as { settings: unknown }).settings).toEqual(expected);
    expect(await settingsOf()).toEqual(expected);
    // An app is told the same.
    expect(await settingsOf("some-app")).toEqual(expected);
  });

  test("with a listing engine global, settings.voice is its listed default", async () => {
    await saveVoiceConfig({ ttsProvider: A });
    expect(await settingsOf()).toEqual({ engine: A, engineLabel: "Engine A", voice: { id: "a1", label: "A One" }, cues: ["laugh", "sigh"] });
  });

  test("a global engine that is not installed is named in settings.error", async () => {
    await saveVoiceConfig({ ttsProvider: `gone-${process.pid}` });
    const settings = await settingsOf();
    expect(settings).toMatchObject({ engine: `gone-${process.pid}`, voice: null, cues: [] });
    expect(String(settings.error)).toContain("not installed");
  });
});

// 070 FR-017, SC-007 (design D-2): an engine whose server API is a setting
// can delete in one configuration and not in the other. `canDelete` was
// `!!engine.deleteVoice`, fixed at registration (G-6), so Settings offered
// Delete for higgs-tts on the wrapper — whose server has no delete — or
// never, whichever way it was declared.
test("070: canDelete and Delete follow the engine's capabilities in its current configuration — no re-registration", async () => {
  const H = `lib-h-${process.pid}`;
  let canDelete = false;
  const removed: string[] = [];
  registerVoiceEngine({
    id: H,
    displayName: "Engine H",
    voiceParams: [],
    voices: async () => [{ id: "made", label: "Made", cloned: true as const }],
    createVoice: async () => ({ id: "made", label: "Made" }),
    deleteVoice: async (id) => void removed.push(id),
    capabilities: async () => ({ deleteVoice: canDelete }),
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
  });
  try {
    expect(entry((await list(`?engine=${H}`)).body.engines, H)).toMatchObject({ canDelete: false });
    const refused = await remove(H, "made");
    expect(refused.status).toBe(422);
    expect(String(refused.body.error)).toMatch(/Engine H cannot delete a voice in its current configuration/);
    expect(removed).toEqual([]);

    canDelete = true;
    expect(entry((await list(`?engine=${H}`)).body.engines, H)).toMatchObject({ canDelete: true });
    expect((await remove(H, "made")).status).toBe(200);
    expect(removed).toEqual(["made"]);
  } finally {
    unregisterVoiceEngine(H);
  }
});

test("070: a capabilities answer that throws is the engine's error in the listing, and Delete is not offered", async () => {
  const H = `lib-h2-${process.pid}`;
  registerVoiceEngine({
    id: H,
    displayName: "Engine H2",
    voiceParams: [],
    createVoice: async () => ({ id: "x", label: "X" }),
    deleteVoice: async () => {},
    capabilities: async () => { throw new Error("H2's settings are damaged"); },
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
  });
  try {
    expect(entry((await list(`?engine=${H}`)).body.engines, H)).toMatchObject({ canDelete: false, error: expect.stringContaining("H2's settings are damaged") });
  } finally {
    unregisterVoiceEngine(H);
  }
});
