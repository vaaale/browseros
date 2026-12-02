// A damaged voice-config.json is reported — never read as defaults and then
// overwritten by the next save.
//
//   npm run test:unit -- tests/voice/voice-config-damaged.test.ts
//
// The bugs:
//
//  1. src/lib/voice/config.ts read the file inside `try { … } catch { return
//     { ...DEFAULT_VOICE_CONFIG }; }`. A file it could not parse came back as
//     the defaults — voice output "off", every engine URL blank — and
//     `saveVoiceConfig` (load, merge the patch, write) then replaced the user's
//     real settings with defaults + one changed field.
//  2. src/lib/voice/voice-hook.ts wrapped its prompt addition in a bare
//     `catch { return undefined; }`, so a config failure silently dropped all
//     voice guidance with nothing in the log.
//  3. `CONFIG_PATH` was computed from dataDir() once, at module load, so the
//     file was resolved against whatever data dir the process started with.
//
// Driven through the /api/voice route handlers Settings → Voice calls, and
// through the hook composition a run uses.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { GET, PATCH } from "../../src/app/api/voice/route";
import { composeHooks, globalRunHooks } from "../../src/lib/assistant/hooks";
import { registerVoiceModeHook } from "../../src/lib/voice/voice-hook";

const DAMAGED = '{"voiceOutput":"audio","ttsProvider":"omnivoice","omnivoice":{"url":"http://tts.lan:8000"';

let env: ReturnType<typeof useTestDataDir>;
const file = () => join(env.dir, "voice-config.json");

test.beforeEach(() => { env = useTestDataDir("voice-config-damaged"); });
test.afterEach(() => env.cleanup());

test("no voice settings yet: Settings gets the defaults", async () => {
  const res = await GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as { config: { voiceOutput: string } };
  expect(body.config.voiceOutput).toBe("off");
});

test("a damaged voice-config.json is reported to Settings, not shown as defaults", async () => {
  writeFileSync(file(), DAMAGED);
  const res = await GET();
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/voice-config\.json/);
});

test("saving a change does not overwrite a damaged voice-config.json", async () => {
  writeFileSync(file(), DAMAGED);
  const res = await PATCH(
    new NextRequest("http://local/api/voice", { method: "PATCH", body: JSON.stringify({ patch: { wakeWord: "computer" } }) }),
  );
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(readFileSync(file(), "utf8")).toBe(DAMAGED);
});

test("the voice prompt hook reports a damaged config instead of silently adding nothing", async () => {
  writeFileSync(file(), DAMAGED);
  registerVoiceModeHook();
  const errors: string[] = [];
  const hooks = composeHooks(globalRunHooks(), (msg) => errors.push(msg));

  await hooks.extendSystemPrompt!({ runId: "r", conversationId: "c", agentId: "a" });

  expect(errors.some((e) => e.includes("voice-config.json"))).toBe(true);
});
