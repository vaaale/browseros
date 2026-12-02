// The capability an app's call needs — including the one rule where a
// PARAMETER adds a requirement (spec 061 FR-004, C-1, C-3; design §4).
//
//   npm run test:unit -- tests/apps/capability-gate.test.ts
//
// An app asks for its run to be spoken by starting it with `speak: true`. The
// method is `assistant:start-run`, whose capability is `assistant`; speaking is
// `voice`, declaration-gated on its own (speech is heard by everyone in the
// room). A gate that knew only method → capability would let any app with
// `assistant` speak. The decision was inline in IframeApp's message handler,
// where nothing but a browser could test it.

import { test, expect } from "@playwright/test";
import { missingCapability } from "../../src/components/apps/capability-gate";
import type { AppCapability } from "../../src/os/types";

const caps = (...c: AppCapability[]) => new Set<AppCapability>(c);
const start = (extra: Record<string, unknown> = {}) => ({ conversationId: "c", agentId: "a", message: "hi", ...extra });

test("starting a run needs assistant", () => {
  expect(missingCapability("assistant:start-run", start(), caps())).toBe("assistant");
  expect(missingCapability("assistant:start-run", start(), caps("assistant"))).toBeNull();
});

test("starting a run TO BE SPOKEN needs voice as well", () => {
  expect(missingCapability("assistant:start-run", start({ speak: true }), caps("assistant"))).toBe("voice");
  expect(missingCapability("assistant:start-run", start({ speak: true }), caps("assistant", "voice"))).toBeNull();
  // speak: false asks for nothing.
  expect(missingCapability("assistant:start-run", start({ speak: false }), caps("assistant"))).toBeNull();
});

test("the voice methods need voice", () => {
  for (const m of ["voice:stop", "voice:get-output", "voice:set-output", "voice:subscribe", "voice:unsubscribe"]) {
    expect(missingCapability(m, {}, caps("assistant")), m).toBe("voice");
    expect(missingCapability(m, {}, caps("voice")), m).toBeNull();
  }
});

test("the existing table is unchanged: a few spot checks, and an unknown method is refused by its own name", () => {
  expect(missingCapability("fs:read", {}, caps("fs:read"))).toBeNull();
  expect(missingCapability("fs:delete", {}, caps("fs:read"))).toBe("fs:write");
  expect(missingCapability("plugin:call", {}, caps("plugin"))).toBeNull();
  expect(missingCapability("no:such-method", {}, caps("fs:read", "voice"))).toBe("no:such-method");
});

// ── 066: voices ─────────────────────────────────────────────────────────────
//
// Listing, a conversation's voice and cloning are `voice` calls. Cloning
// READS a file of the user's (the reference recording) and, from bytes,
// WRITES one: `voice` alone must never make the VFS readable or writable
// (C-8), so the gate asks for the file grants an `fs:read`/`fs:write` call
// would.

const VOICE_066 = ["voice:list-voices", "voice:get-conversation-voice", "voice:set-conversation-voice", "voice:create-voice", "voice:delete-voice"];

test("066: the five voice-library methods need voice", () => {
  for (const m of VOICE_066) {
    const params = m === "voice:create-voice" ? { audio: { path: "/r.wav" } } : {};
    expect(missingCapability(m, params, caps("assistant", "fs:read")), m).toBe("voice");
    expect(missingCapability(m, params, caps("voice", "fs:read")), m).toBeNull();
  }
});

test("066 FR-015: a voice preview needs voice — and no file grant", () => {
  const params = { voice: { engine: "higgs-tts", id: "mira" }, text: "Hello." };
  expect(missingCapability("voice:preview", params, caps("assistant"))).toBe("voice");
  expect(missingCapability("voice:preview", params, caps("voice"))).toBeNull();
});

test("061 FR-018: speaking a stored reply again needs voice — and no file grant", () => {
  const params = { conversationId: "app.x.1", messageId: "a1" };
  expect(missingCapability("voice:speak", params, caps("assistant"))).toBe("voice");
  expect(missingCapability("voice:speak", params, caps("voice"))).toBeNull();
});

test("066: cloning from a VFS path needs fs:read too (C-8)", () => {
  const fromPath = { engine: "e", label: "L", transcript: "t", audio: { path: "/Characters/Mira/voice.wav" } };
  expect(missingCapability("voice:create-voice", fromPath, caps("voice"))).toBe("fs:read");
  expect(missingCapability("voice:create-voice", fromPath, caps("voice", "fs:read"))).toBeNull();
});

test("066: cloning from bytes needs fs:read AND fs:write — core saves them to the VFS first (C-8)", () => {
  const fromBytes = { engine: "e", label: "L", transcript: "t", audio: { path: "/v.wav", bytes: "AAAA" } };
  expect(missingCapability("voice:create-voice", fromBytes, caps("voice", "fs:read"))).toBe("fs:write");
  expect(missingCapability("voice:create-voice", fromBytes, caps("voice", "fs:write"))).toBe("fs:read");
  expect(missingCapability("voice:create-voice", fromBytes, caps("voice", "fs:read", "fs:write"))).toBeNull();
});

// 067: what Settings → Voice speaks with, and a reference BOS records for the
// app (C-3). The app gets bytes and reads or writes no file, so `voice` alone —
// `createVoice` asks for the file grants when the bytes are saved. A pin: the
// entries landed with the stubs.
const VOICE_067 = ["voice:get-settings-voice", "voice:record", "voice:stop-recording"];

test("067: the settings voice and recording need voice — and no file grant", () => {
  for (const m of VOICE_067) {
    const params = m === "voice:record" ? { maxSeconds: 10 } : {};
    expect(missingCapability(m, params, caps("assistant", "fs:read", "fs:write")), m).toBe("voice");
    expect(missingCapability(m, params, caps("voice")), m).toBeNull();
  }
});

// 066 FR-018 (2026-10-24): transcribing a recording's BYTES reads no file, so
// `voice` alone; one in Files is read by BOS for the app, so fs:read too —
// C-8's rule, as cloning from a path.
test("066 FR-018: transcribing bytes needs voice; a recording in Files needs fs:read too", () => {
  const fromBytes = { audio: { bytes: new ArrayBuffer(4), mimeType: "audio/wav" } };
  expect(missingCapability("voice:transcribe", fromBytes, caps("fs:read"))).toBe("voice");
  expect(missingCapability("voice:transcribe", fromBytes, caps("voice"))).toBeNull();
  const fromPath = { audio: { path: "/Voices/take.wav" } };
  expect(missingCapability("voice:transcribe", fromPath, caps("voice"))).toBe("fs:read");
  expect(missingCapability("voice:transcribe", fromPath, caps("voice", "fs:read"))).toBeNull();
});

test("Workflows US24 FR-102: showing a surface needs no capability, title or not", () => {
  expect(missingCapability("surface:open", { key: "b", operations: [] }, new Set())).toBeNull();
  expect(missingCapability("surface:open", { key: "b", title: "Review", operations: [] }, new Set())).toBeNull();
});
