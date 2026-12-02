// Settings → Voice can ask the active engine whether it is ready (spec 054
// follow-on for the higgs-tts item, PRD FR-003).
//
//   npm run test:unit -- tests/voice/engine-status.test.ts
//
// An engine that talks to a server (Higgs, OmniVoice, a plugin) had no way to
// say "unreachable" or "model not loaded" except by failing the next reply.
// `VoiceEnginePlugin.status?(config)` answers it, and GET /api/voice/status
// asks the ACTIVE engine. A status check that throws is reported with its
// cause — never shown as "ready".

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/voice/status/route";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

let env: ReturnType<typeof useTestDataDir>;
const ids: string[] = [];
function use(id: string, status?: VoiceEnginePlugin["status"]) {
  registerVoiceEngine({ id, displayName: id, ...(status ? { status } : {}), speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  ids.push(id);
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: id }));
}
const body = async () => (await GET()).json();

test.beforeEach(() => { env = useTestDataDir("engine-status"); });
test.afterEach(async () => {
  for (const id of ids.splice(0)) unregisterVoiceEngine(id);
  await env.cleanup();
});

test("the active engine's own answer is returned", async () => {
  use("fake-ready", async () => ({ ok: true, detail: "model loaded on RTX 3090" }));
  expect(await body()).toEqual({ engine: "fake-ready", supported: true, ok: true, detail: "model loaded on RTX 3090" });
});

test("an engine that cannot tell says so — not 'ready'", async () => {
  use("fake-silent");
  expect(await body()).toEqual({ engine: "fake-silent", supported: false });
});

test("a status check that throws is reported with its cause", async () => {
  use("fake-down", async () => {
    throw new Error("connect ECONNREFUSED wizzo:8020");
  });
  expect(await body()).toEqual({ engine: "fake-down", supported: true, ok: false, detail: "connect ECONNREFUSED wizzo:8020" });
});
