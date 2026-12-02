// Settings → Voice never destroys the OpenAI key (the one masking policy,
// src/lib/config/mask.ts; 002-configuration-system FR-003/FR-014).
//
//   npm run test:unit -- tests/voice/voice-openai-key.test.ts
//
// The reproduction (found by the voice spec owner). `GET /api/voice` answered
// the stored key masked as "***" (`redactVoiceConfig`). Editing ANY OpenAI
// field in Settings → Voice re-sends the whole `openai` object it was given
// (VoiceTab.tsx's `updateOpenAI`: `save({ openai: next.openai })`), mask
// included — and `saveVoiceConfig` merged it as it came:
//
//   openai: { ...current.openai, ...(patch.openai ?? {}) }   // apiKey: "***"
//
// so changing the TTS model replaced the user's key with "***". The key is now
// masked as every secret is — answered blank, with `secretsSet` saying one is
// stored — and a blank key in a save keeps the stored one. Driven through the
// route, as the tab does.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET, PATCH } from "../../src/app/api/voice/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("voice-openai-key");
});
test.afterEach(() => env.cleanup());

const KEY = "sk-fixture-voice-key-0001";

const patch = (body: unknown) => PATCH(new NextRequest("http://bos.test/api/voice", { method: "PATCH", body: JSON.stringify(body) }));
const stored = () => JSON.parse(readFileSync(join(env.dir, "voice-config.json"), "utf8")) as { openai: { apiKey: string; model: string } };

type VoiceAnswer = { config: { openai: Record<string, unknown> }; secretsSet: Record<string, boolean> };

test("GET answers the key blank and says one is stored", async () => {
  expect((await patch({ patch: { openai: { apiKey: KEY } } })).status).toBe(200);
  const res = await GET();
  const text = await res.text();
  expect(text).not.toContain(KEY);
  const body = JSON.parse(text) as VoiceAnswer;
  expect(body.config.openai.apiKey).toBe("");
  expect(body.secretsSet).toEqual({ "openai.apiKey": true });
});

test("changing another OpenAI field the way the tab does — the whole object, as answered — keeps the key", async () => {
  expect((await patch({ patch: { openai: { apiKey: KEY } } })).status).toBe(200);
  const { config } = (await (await GET()).json()) as VoiceAnswer;

  const res = await patch({ patch: { openai: { ...config.openai, model: "tts-1-hd" } } });
  expect(res.status).toBe(200);
  const answer = (await res.json()) as VoiceAnswer;
  expect(JSON.stringify(answer)).not.toContain(KEY);
  expect(answer.secretsSet).toEqual({ "openai.apiKey": true });
  expect(stored().openai).toEqual(expect.objectContaining({ apiKey: KEY, model: "tts-1-hd" }));
});

test("a new key replaces the stored one", async () => {
  expect((await patch({ patch: { openai: { apiKey: KEY } } })).status).toBe(200);
  const next = "sk-fixture-voice-key-0002";
  expect((await patch({ patch: { openai: { apiKey: next } } })).status).toBe(200);
  expect(stored().openai.apiKey).toBe(next);
});
