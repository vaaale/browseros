// BOS's two built-in engines take a per-conversation voice
// (spec 066 FR-002, FR-006; design ADR-2 "Built-in engines").
//
//   npm run test:unit -- tests/voice/builtin-engine-voices.test.ts
//
// Before 066 neither could: OpenAI's body always carried `cfg.openai.voice`
// (`tts/openai.ts`), and OmniVoice's `streamOmnivoice(text, cfg, voice?)`
// took a voice that its `speak` never passed:
//
//   const res = await streamOmnivoice(spoken, cfg);
//
// Driven through POST /api/voice/tts against a loopback stub of each server,
// so what is asserted is the request the engine really sends.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import http from "http";
import type { AddressInfo } from "net";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST as tts } from "../../src/app/api/voice/tts/route";
import { getVoiceEngine } from "../../src/lib/voice/engine-registry";
import { loadVoiceConfig } from "../../src/lib/voice/config";

let env: ReturnType<typeof useTestDataDir>;
let server: http.Server;
let base: string;
let requests: { url: string; body: Record<string, unknown> }[];
let profiles: unknown;

test.beforeEach(async () => {
  env = useTestDataDir("builtin-engine-voices");
  requests = [];
  profiles = { voices: [{ name: "narrator" }, "nova"] };
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/tts/voices") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(profiles));
      }
      requests.push({ url: req.url ?? "", body: raw ? JSON.parse(raw) : {} });
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.alloc(64));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterEach(async () => {
  await new Promise((r) => server.close(r));
  await env.cleanup();
});

function configure(cfg: Record<string, unknown>) {
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify(cfg));
}
async function speak(body: Record<string, unknown>) {
  const res = await tts(new NextRequest("http://localhost/api/voice/tts", { method: "POST", body: JSON.stringify(body) }));
  const json = (await res.json()) as Record<string, unknown>;
  expect(res.status, String(json.error)).toBe(200);
}

test("openai-compatible: the voice's id and speed are sent, not the settings'", async () => {
  configure({ ttsProvider: "omnivoice", openai: { url: base, voice: "alloy", speed: 1 } });
  await speak({ text: "Hello.", voice: { engine: "openai-compatible", id: "onyx", params: { speed: 1.5 } } });
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("/v1/audio/speech");
  expect(requests[0]!.body).toMatchObject({ voice: "onyx", speed: 1.5, input: "Hello." });

  await speak({ text: "Again.", voice: { engine: "openai-compatible", id: "onyx" } });
  expect(requests[1]!.body).toMatchObject({ voice: "onyx", speed: 1 });
});

test("openai-compatible declares speed and no voice list (US2 AS-3: the id is passed as given)", () => {
  const engine = getVoiceEngine("openai-compatible")!;
  expect(engine.voiceParams?.map((p) => p.name)).toEqual(["speed"]);
  expect(engine.voices).toBeUndefined();
});

test("omnivoice alias:<name> → voice, design:<x> → instruct; tags stripped for both; the seed param honoured", async () => {
  configure({ ttsProvider: "openai-compatible", omnivoice: { url: base, voiceSource: "clone", refAudioPath: "/srv/ref.wav", refText: "ref", seed: 42 } });
  const cues = { delivery: [], marks: [{ at: 6, name: "laughter" }] };

  await speak({ text: "Hello there.", cues, voice: { engine: "omnivoice", id: "alias:nova", params: { seed: 7 } } });
  expect(requests[0]!.url).toBe("/tts/stream-chunks");
  expect(requests[0]!.body).toMatchObject({ voice: "nova", seed: 7, text: "Hello there." });
  expect(requests[0]!.body).not.toHaveProperty("ref_audio");
  expect(requests[0]!.body).not.toHaveProperty("instruct");

  await speak({ text: "Hello [sigh] there.", voice: { engine: "omnivoice", id: "design:warm, low, British" } });
  expect(requests[1]!.body).toMatchObject({ instruct: "warm, low, British", seed: 42, text: "Hello there." });
  expect(requests[1]!.body).not.toHaveProperty("voice");
  expect(requests[1]!.body).not.toHaveProperty("ref_audio");
});

test("omnivoice: a voice id it does not know is refused naming it — never spoken in the settings' voice", async () => {
  configure({ ttsProvider: "omnivoice", omnivoice: { url: base } });
  const res = await tts(new NextRequest("http://localhost/api/voice/tts", {
    method: "POST",
    body: JSON.stringify({ text: "Hello.", voice: { engine: "omnivoice", id: "mira" } }),
  }));
  expect(res.status).toBe(500);
  expect(String(((await res.json()) as { error: string }).error)).toMatch(/"mira"/);
  expect(requests).toEqual([]);
});

test("omnivoice's promptInstructions are empty for an alias voice while Settings is in clone mode", async () => {
  configure({ omnivoice: { url: base, voiceSource: "clone", refAudioPath: "/srv/ref.wav" } });
  const cfg = (await loadVoiceConfig()) as unknown as Record<string, unknown>;
  const engine = getVoiceEngine("omnivoice")!;
  expect(await engine.promptInstructions!(cfg)).toContain("[[laughter]]");
  expect(await engine.promptInstructions!(cfg, { id: "alias:nova" })).toBeFalsy();
});

test("omnivoice voices(): the built-in aliases and the server's profiles, deduped, then the current design", async () => {
  configure({ omnivoice: { url: base, voiceSource: "alias", designGender: "female", designPitch: "low" } });
  const cfg = (await loadVoiceConfig()) as unknown as Record<string, unknown>;
  const engine = getVoiceEngine("omnivoice")!;
  expect(engine.voiceParams?.map((p) => p.name)).toEqual(["speed", "seed"]);
  const voices = await engine.voices!(cfg);
  expect(voices.map((v) => v.id)).toEqual([
    "alias:alloy", "alias:echo", "alias:fable", "alias:onyx", "alias:nova", "alias:shimmer", "alias:narrator", "design:female, low",
  ]);
  expect(voices.find((v) => v.id === "design:female, low")?.label).toBe("Design: female, low");
  expect(voices.find((v) => v.id === "alias:nova")?.label).toBe("nova");
});

test("omnivoice voices() fails with the server's reason when its profiles cannot be read", async () => {
  configure({ omnivoice: { url: base } });
  await new Promise((r) => server.close(r));
  server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const cfg = (await loadVoiceConfig()) as unknown as Record<string, unknown>;
  (cfg.omnivoice as Record<string, unknown>).url = "http://127.0.0.1:9";
  await expect(getVoiceEngine("omnivoice")!.voices!(cfg)).rejects.toThrow(/Omnivoice unreachable/);
});

// ── 067 A-6: OmniVoice says which voice Settings → Voice speaks with ─────────
// It marked no `default`, so nothing — the Assistant's popover, an app's
// "None — Settings → Voice decides (…)" — could name Settings' OmniVoice
// voice. The listed `default` is the voice an engine speaks with no
// conversation voice (VoiceListing.default).

test("omnivoice voices(): with source alias, Settings' alias is the default; with source design, the design", async () => {
  const engine = getVoiceEngine("omnivoice")!;
  configure({ omnivoice: { url: base, voiceSource: "alias", voice: "narrator", designGender: "female" } });
  let voices = await engine.voices!((await loadVoiceConfig()) as unknown as Record<string, unknown>);
  expect(voices.filter((v) => v.default).map((v) => v.id)).toEqual(["alias:narrator"]);

  configure({ omnivoice: { url: base, voiceSource: "design", voice: "narrator", designGender: "female", designPitch: "low" } });
  voices = await engine.voices!((await loadVoiceConfig()) as unknown as Record<string, unknown>);
  expect(voices.filter((v) => v.default).map((v) => v.id)).toEqual(["design:female, low"]);
});

test("omnivoice voices(): in clone mode no listed voice is Settings' — none is the default", async () => {
  configure({ omnivoice: { url: base, voiceSource: "clone", refAudioPath: "/srv/ref.wav", voice: "nova" } });
  const voices = await getVoiceEngine("omnivoice")!.voices!((await loadVoiceConfig()) as unknown as Record<string, unknown>);
  expect(voices.some((v) => v.default)).toBe(false);
});

test("omnivoice: an error answer whose body cannot be read is reported with that cause, not as its status text", async () => {
  configure({ ttsProvider: "omnivoice", omnivoice: { url: base, voiceSource: "alias", voice: "nova" } });
  await new Promise((r) => server.close(r));
  // A 500 that promises a body and drops the connection half-way.
  server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { "content-type": "text/plain", "content-length": "1000" });
    res.write("CUDA out of");
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  configure({ ttsProvider: "omnivoice", omnivoice: { url: `http://127.0.0.1:${port}`, voiceSource: "alias", voice: "nova" } });
  const res = await tts(new NextRequest("http://localhost/api/voice/tts", { method: "POST", body: JSON.stringify({ text: "Hello." }) }));
  const json = (await res.json()) as { error: string };
  expect(res.status).toBe(500);
  expect(json.error).toContain("Omnivoice TTS error 500");
  expect(json.error).toContain("its body could not be read");
});
