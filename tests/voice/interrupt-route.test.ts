// POST /api/voice/interrupt stops the engine that was SPEAKING
// (spec 066 ADR-5; design §7).
//
//   npm run test:unit -- tests/voice/interrupt-route.test.ts
//
// It interrupted the configured engine only, and read its body bare
// (`interrupt/route.ts`, before 066):
//
//   const body = await req.json() as { sessionId?: string };
//   …
//   const engine = getVoiceEngine(cfg.ttsProvider);
//
// so a barge-in on a conversation spoken by higgs stopped OmniVoice and left
// higgs' GPU running, and a body that was not JSON was a 500.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST as interrupt } from "../../src/app/api/voice/interrupt/route";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";

const A = `intr-a-${process.pid}`;
const B = `intr-b-${process.pid}`;
let env: ReturnType<typeof useTestDataDir>;
let stopped: string[];

test.beforeEach(() => {
  env = useTestDataDir("interrupt-route");
  stopped = [];
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: B }));
  for (const id of [A, B]) {
    registerVoiceEngine({ id, displayName: id, speak: async () => ({ durationMs: 0 }), interrupt: async () => void stopped.push(id) });
  }
});
test.afterEach(async () => {
  unregisterVoiceEngine(A);
  unregisterVoiceEngine(B);
  await env.cleanup();
});

const post = (body: string) => interrupt(new NextRequest("http://localhost/api/voice/interrupt", { method: "POST", body }));

test("the named engine is interrupted, not the configured one", async () => {
  const res = await post(JSON.stringify({ engine: A }));
  expect(res.status).toBe(200);
  expect(stopped).toEqual([A]);
});

test("no engine named: the configured one, as before", async () => {
  expect((await post("{}")).status).toBe(200);
  expect(stopped).toEqual([B]);
});

test("a body that is not JSON is a 400, not a 500", async () => {
  const res = await post("{nope");
  expect(res.status).toBe(400);
  expect(stopped).toEqual([]);
});

test("an engine that is not installed is a 404 naming it — nothing else is stopped in its place", async () => {
  const res = await post(JSON.stringify({ engine: "gone-engine" }));
  expect(res.status).toBe(404);
  expect(String(((await res.json()) as { error: string }).error)).toContain("gone-engine");
  expect(stopped).toEqual([]);
});
