// VoiceConfig.speak is additive and backward-compatible (spec 061 FR-014).
//
//   npm run test:unit -- tests/voice/voice-config-speak.test.ts
//
// `data/` is shared across versions (AGENTS.md §1.3): a file written before
// 061 has no `speak`, and must read as "all" — today's behaviour; and a file
// written by NEWER code may carry keys this code does not know, which a save
// here must not drop.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { loadVoiceConfig, saveVoiceConfig } from "../../src/lib/voice/config";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("voice-config-speak"); });
test.afterEach(async () => { await env.cleanup(); });

test("a file written before 061 reads speak as \"all\"", async () => {
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: "omnivoice", voiceOutput: "audio" }));
  expect((await loadVoiceConfig()).speak).toBe("all");
});

test("speak is saved, and a key from newer code survives a save", async () => {
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: "omnivoice", fromTheFuture: 7 }));
  await saveVoiceConfig({ speak: "quoted" });
  const stored = JSON.parse(readFileSync(join(env.dir, "voice-config.json"), "utf8"));
  expect(stored.speak).toBe("quoted");
  expect(stored.fromTheFuture).toBe(7);
  expect((await loadVoiceConfig()).speak).toBe("quoted");
});

test("an unknown speak value is refused by name, and nothing is written", async () => {
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ speak: "quoted" }));
  await expect(saveVoiceConfig({ speak: "loud" as never })).rejects.toThrow(/speak.*loud/);
  expect((await loadVoiceConfig()).speak).toBe("quoted");
});
