// BOS's ONE speech-recognition path, POST /api/voice/stt (spec 066 FR-017,
// FR-019; design §12.2 ADR-11).
//
//   npm run test:unit -- tests/voice/stt-route.test.ts
//
// Before: the route took multipart `audio` only and answered EVERY failure as
// a 500 —
//
//   } catch (err) {
//     return NextResponse.json({ error: (err as Error).message }, { status: 500 });
//
// — a body that was not multipart, the STT server's own refusal and a server
// that did not answer alike. Nothing told "speech recognition is not
// configured" apart: a blank STT URL fetched the relative
// `/v1/audio/transcriptions` and failed as a URL parse error. The clone
// dialogs (FR-016) need three answers kept apart — text, "not configured"
// (show nothing) and a failure (show it) — and a recording in Files (Role
// Play's frame reads only text from Files, so BOS reads the file for it).
//
// Through the route, against a loopback stub STT server.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startStubStt, type StubStt } from "./_stub-stt";
import { POST } from "../../src/app/api/voice/stt/route";
import { saveVoiceConfig } from "../../src/lib/voice/config";
import * as vfs from "../../src/os/vfs";

let env: ReturnType<typeof useTestDataDir>;
let stt: StubStt;
test.beforeEach(async () => {
  env = useTestDataDir("stt-route");
  stt = await startStubStt();
  await saveVoiceConfig({ sttUrl: stt.url, sttModel: "whisper-stub", language: "nb" });
});
test.afterEach(async () => {
  await stt.close();
  await env.cleanup();
});

const WAV = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 5, 6]);

async function post(fields: Record<string, string | Blob>, headers: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await POST(new NextRequest("http://bos.test/api/voice/stt", { method: "POST", body: form, headers }));
  return { status: res.status, json: (await res.json()) as { transcript?: string; error?: string; name?: string } };
}

test("a recording's bytes are transcribed by the configured server, with its model and language", async () => {
  stt.answer(200, { text: "The ferry won't run in this." });
  expect(await post({ audio: new Blob([WAV], { type: "audio/wav" }) })).toEqual({ status: 200, json: { transcript: "The ferry won't run in this." } });
  expect(stt.requests).toEqual([
    { path: "/v1/audio/transcriptions", file: { bytes: WAV.length, type: "audio/wav", name: "audio.wav", first: [82, 73, 70, 70] }, model: "whisper-stub", language: "nb", responseFormat: "json" },
  ]);
});

test("a recording in Files is read by BOS and its bytes transcribed (FR-019)", async () => {
  await vfs.writeBuffer("/Voices/take.wav", Buffer.from(WAV));
  stt.answer(200, { text: "From Files." });
  expect(await post({ path: "/Voices/take.wav" })).toEqual({ status: 200, json: { transcript: "From Files." } });
  expect(stt.requests[0]?.file).toEqual({ bytes: WAV.length, type: "audio/wav", name: "audio.wav", first: [82, 73, 70, 70] });
});

test("no STT URL: refused as not configured, by name, and nothing is read or asked (FR-017)", async () => {
  await saveVoiceConfig({ sttUrl: "   " });
  const res = await post({ path: "/Voices/none.wav" });
  expect(res.status).toBe(503);
  expect(res.json.name).toBe("SttNotConfiguredError");
  expect(res.json.error).toMatch(/speech recognition is not configured.*Settings → Voice/);
  expect(stt.requests).toEqual([]);
});

test("the server's own refusal is a 502 with its status and body — not a bare 500", async () => {
  stt.answer(500, "model not loaded");
  const res = await post({ audio: new Blob([WAV], { type: "audio/wav" }) });
  expect(res.status).toBe(502);
  expect(res.json.name).toBe("SttServerError");
  expect(res.json.error).toContain("HTTP 500");
  expect(res.json.error).toContain("model not loaded");
});

test("a server that does not answer is a 502 naming its URL", async () => {
  await stt.close();
  const res = await post({ audio: new Blob([WAV], { type: "audio/wav" }) });
  expect(res.status).toBe(502);
  expect(res.json.name).toBe("SttServerError");
  expect(res.json.error).toContain(`cannot reach the speech recognition server at ${stt.url}`);
  stt = await startStubStt(); // afterEach closes it
});

test("a path that is no file, not a recording's type, or not absolute is refused by name", async () => {
  const missing = await post({ path: "/Voices/none.wav" });
  expect(missing.status).toBe(404);
  expect(missing.json.error).toBe("there is no file /Voices/none.wav");
  await vfs.writeBuffer("/Voices/notes.txt", Buffer.from("hello"));
  const text = await post({ path: "/Voices/notes.txt" });
  expect(text.status).toBe(400);
  expect(text.json.error).toMatch(/not a recording's type/);
  const relative = await post({ path: "Voices/take.wav" });
  expect(relative.status).toBe(400);
  expect(stt.requests).toEqual([]);
});

test("a body that is neither a recording nor a path is a 400, not a 500", async () => {
  expect((await post({})).status).toBe(400);
  const res = await POST(new NextRequest("http://bos.test/api/voice/stt", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
  expect(res.status).toBe(400);
});
