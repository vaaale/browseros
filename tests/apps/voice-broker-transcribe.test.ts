// An app transcribes a recording through BOS's one speech recognition —
// `__bos.voice.transcribe(audio)` as the parent-frame broker serves it (spec
// 066 FR-018, C-11; design §12.3 ADR-12).
//
//   npm run test:unit -- tests/apps/voice-broker-transcribe.test.ts
//
// Reported 2026-10-24: cloning a voice in Role Play needs the transcript of the
// picked recording, typed by hand. An app runs at an opaque origin and cannot
// reach POST /api/voice/stt itself, and there was no `voice:transcribe` —
//
//   default:
//     throw new Error(`unknown voice method ${method}`);
//
// The broker relays AS THE APP (`x-bos-app`) to the real route, here with its
// fetch handed to the route handler itself, which asks a loopback stub STT
// server: bytes in, `{ text }` out; a file in Files by its path; "not
// configured" rejected by NAME, so the app shows nothing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startStubStt, type StubStt } from "../voice/_stub-stt";
import { POST as stt } from "../../src/app/api/voice/stt/route";
import { saveVoiceConfig } from "../../src/lib/voice/config";
import * as vfs from "../../src/os/vfs";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";

let env: ReturnType<typeof useTestDataDir>;
let server: StubStt;
let relayed: { url: string; headers: Record<string, string> }[];
const original = globalThis.fetch;

test.beforeEach(async () => {
  env = useTestDataDir("voice-broker-transcribe");
  server = await startStubStt();
  await saveVoiceConfig({ sttUrl: server.url });
  relayed = [];
  // The broker's same-origin fetch, answered by the real route; anything else
  // (the route's own request to the stub server) goes out as it would.
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) {
      relayed.push({ url: input, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return stt(new NextRequest(`http://bos.test${input}`, init as never));
    }
    return original(input as never, init);
  }) as typeof fetch;
});
test.afterEach(async () => {
  globalThis.fetch = original;
  await server.close();
  await env.cleanup();
});

const target = { windowId: "w1", push: () => undefined };
const broker = () => getVoiceBroker("vt-app");
const WAV = new Uint8Array([82, 73, 70, 70, 9, 9, 9, 9]);

test("a recording's bytes — an ArrayBuffer from the frame — come back as { text }, asked as the app", async () => {
  server.answer(200, { text: "The ferry won't run in this." });
  expect(await broker().handle("voice:transcribe", { audio: { bytes: WAV.buffer, mimeType: "audio/wav" } }, target)).toEqual({ text: "The ferry won't run in this." });
  expect(relayed).toEqual([{ url: "/api/voice/stt", headers: expect.objectContaining({ "x-bos-app": "vt-app" }) }]);
  expect(server.requests[0]?.file).toMatchObject({ bytes: WAV.length, type: "audio/wav", first: [82, 73, 70, 70] });
});

test("a recording in Files, by its path, is read by BOS for the app", async () => {
  await vfs.writeBuffer("/Voices/take.wav", Buffer.from(WAV));
  server.answer(200, { text: "From Files." });
  expect(await broker().handle("voice:transcribe", { audio: { path: "/Voices/take.wav" } }, target)).toEqual({ text: "From Files." });
  expect(server.requests[0]?.file.bytes).toBe(WAV.length);
});

test("speech recognition not configured: rejected by name, SttNotConfiguredError — the app shows nothing", async () => {
  await saveVoiceConfig({ sttUrl: "" });
  const err = (await broker().handle("voice:transcribe", { audio: { bytes: WAV.buffer } }, target).then(() => null, (e: Error) => e)) as Error | null;
  expect(err?.name).toBe("SttNotConfiguredError");
  expect(err?.message).toMatch(/not configured/);
  expect(server.requests).toEqual([]);
});

test("the server's failure reaches the app in its own words, named", async () => {
  server.answer(500, "model not loaded");
  const err = (await broker().handle("voice:transcribe", { audio: { bytes: WAV.buffer } }, target).then(() => null, (e: Error) => e)) as Error | null;
  expect(err?.name).toBe("SttServerError");
  expect(err?.message).toContain("model not loaded");
});

test("audio that is neither bytes nor a path is refused before anything is asked", async () => {
  await expect(broker().handle("voice:transcribe", {}, target)).rejects.toThrow(/audio must be \{ bytes/);
  await expect(broker().handle("voice:transcribe", { audio: { bytes: "AAAA" } }, target)).rejects.toThrow(/ArrayBuffer/);
  expect(relayed).toEqual([]);
});
