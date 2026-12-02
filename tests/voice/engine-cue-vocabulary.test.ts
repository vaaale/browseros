// The active voice engine owns the cue vocabulary and the instructions that
// teach it (spec 054 §4, acceptance 5 and 7).
//
//   npm run test:unit -- tests/voice/engine-cue-vocabulary.test.ts
//
// Before 054, OmniVoice's tag list was written into the assistant's AGENT.md
// (`## Voice mode`), so one engine's vocabulary was part of an agent's
// personality and was advertised whatever engine was selected. Now:
//   - the engine declares `cues` and `promptInstructions`;
//   - the voice-mode hook adds the ACTIVE engine's instructions to the system
//     prompt only while output is on;
//   - /api/voice lists each engine's cues for the browser's segmenter;
//   - /api/voice/tts hands an engine only the cues it declared, and an engine
//     with no vocabulary gets clean text and no cues at all.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET as getVoice } from "../../src/app/api/voice/route";
import { POST as tts } from "../../src/app/api/voice/tts/route";
import { composeHooks, globalRunHooks } from "../../src/lib/assistant/hooks";
import { voiceCuesBlock } from "../../src/lib/voice/cue-instructions";
import { registerVoiceModeHook } from "../../src/lib/voice/voice-hook";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const INSTRUCTIONS = "Speech cues: write [[amusement]] or [[laughter]] where they fit.";

type SpeakCall = { text: string; cues?: unknown };

function fakeEngine(id: string, opts: { vocabulary: boolean }): { engine: VoiceEnginePlugin; calls: SpeakCall[] } {
  const calls: SpeakCall[] = [];
  const engine: VoiceEnginePlugin = {
    id,
    displayName: id,
    ...(opts.vocabulary
      ? {
          cues: [
            { name: "amusement", kind: "delivery", group: "emotion" },
            { name: "laughter", kind: "positional" },
          ],
          promptInstructions: async () => INSTRUCTIONS,
        }
      : {}),
    async speak(text, _config, _sessionId, ...rest: unknown[]) {
      calls.push({ text, ...(rest.length && rest[0] !== undefined ? { cues: rest[0] } : {}) });
      return { durationMs: 10 };
    },
    async interrupt() {},
  };
  return { engine, calls };
}

let env: ReturnType<typeof useTestDataDir>;
const registered: string[] = [];
function use(engine: VoiceEnginePlugin) {
  registerVoiceEngine(engine);
  registered.push(engine.id);
}
function configure(patch: Record<string, unknown>) {
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify(patch));
}
/** What voice adds to a spoken run's system prompt: the `voiceCues` block (the
 *  engine's own instructions, 061 FR-012) and the voice-mode hook's guidance.
 *  tests/assistant/voice-cues-block.test.ts drives the same through a real run. */
async function systemPromptAddition(): Promise<string> {
  registerVoiceModeHook();
  const errors: string[] = [];
  const hooks = composeHooks(globalRunHooks(), (msg) => errors.push(msg));
  const extra = await hooks.extendSystemPrompt!({ runId: "r", conversationId: "c", agentId: "a" });
  expect(errors).toEqual([]);
  return [await voiceCuesBlock(), extra ?? ""].filter(Boolean).join("\n\n");
}

test.beforeEach(() => { env = useTestDataDir("engine-cue-vocabulary"); });
test.afterEach(async () => {
  for (const id of registered.splice(0)) unregisterVoiceEngine(id);
  await env.cleanup();
});

test("the active engine's instructions reach the system prompt while output is on, identical turn to turn (AC5)", async () => {
  use(fakeEngine("fake-expressive", { vocabulary: true }).engine);
  configure({ ttsProvider: "fake-expressive", voiceOutput: "audio" });

  const first = await systemPromptAddition();
  expect(first).toContain(INSTRUCTIONS);
  expect(await systemPromptAddition()).toBe(first);
});

test("output off, or an engine without instructions, adds no cue instructions (AC5)", async () => {
  use(fakeEngine("fake-expressive", { vocabulary: true }).engine);
  use(fakeEngine("fake-plain", { vocabulary: false }).engine);

  configure({ ttsProvider: "fake-expressive", voiceOutput: "off" });
  expect(await systemPromptAddition()).not.toContain(INSTRUCTIONS);

  configure({ ttsProvider: "fake-plain", voiceOutput: "audio" });
  const plain = await systemPromptAddition();
  expect(plain).toContain("VOICE MODE"); // voice guidance itself is still there
  expect(plain).not.toContain("[[");
});

test("/api/voice lists each engine's cue vocabulary (FR-008)", async () => {
  use(fakeEngine("fake-expressive", { vocabulary: true }).engine);
  const body = (await (await getVoice()).json()) as { engines: { id: string; cues?: unknown }[] };
  expect(body.engines.find((e) => e.id === "fake-expressive")?.cues).toEqual([
    { name: "amusement", kind: "delivery", group: "emotion" },
    { name: "laughter", kind: "positional" },
  ]);
});

const say = (body: unknown) =>
  tts(new NextRequest("http://local/api/voice/tts", { method: "POST", body: JSON.stringify(body) }));

test("an engine receives only the cues it declared (FR-009, FR-010)", async () => {
  const { engine, calls } = fakeEngine("fake-expressive", { vocabulary: true });
  use(engine);
  configure({ ttsProvider: "fake-expressive", voiceOutput: "audio" });

  const res = await say({
    text: "Ha, that one. Anyway.",
    cues: { delivery: ["amusement", "whispering"], marks: [{ at: 0, name: "laughter" }, { at: 13, name: "burping" }] },
  });
  expect(res.status).toBe(200);
  expect(calls).toEqual([
    { text: "Ha, that one. Anyway.", cues: { delivery: ["amusement"], marks: [{ at: 0, name: "laughter" }] } },
  ]);
});

test("an engine without a vocabulary gets clean text and no cues (FR-009, AC7)", async () => {
  const { engine, calls } = fakeEngine("fake-plain", { vocabulary: false });
  use(engine);
  configure({ ttsProvider: "fake-plain", voiceOutput: "audio" });

  await say({ text: "Ha, that one.", cues: { delivery: ["amusement"], marks: [{ at: 0, name: "laughter" }] } });
  expect(calls).toEqual([{ text: "Ha, that one." }]);
});

test("OmniVoice advertises its tags only in voice-clone mode, the only mode that accepts them (FR-011, AC7)", async () => {
  configure({ ttsProvider: "omnivoice", voiceOutput: "audio", omnivoice: { voiceSource: "alias" } });
  expect(await systemPromptAddition()).not.toContain("[[laughter]]");

  configure({ ttsProvider: "omnivoice", voiceOutput: "audio", omnivoice: { voiceSource: "clone" } });
  expect(await systemPromptAddition()).toContain("[[laughter]]");
});

test("no agent's personality carries an engine's vocabulary (FR-012)", () => {
  const agent = readFileSync(join(__dirname, "../../seed/agents/assistant/AGENT.md"), "utf8");
  expect(agent).not.toMatch(/## Voice mode/);
  expect(agent).not.toMatch(/\[laughter\]|\[sigh\]/);
});

test("OmniVoice in voice-clone mode receives its own [tag] where the cue stood (FR-011)", async () => {
  const { createServer } = await import("http");
  const bodies: { text: string }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(Buffer.alloc(64));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    configure({ ttsProvider: "omnivoice", voiceOutput: "audio", omnivoice: { voiceSource: "clone", refAudioPath: "/ref.wav", url: `http://127.0.0.1:${port}` } });
    const res = await say({ text: "Ha, that one.", cues: { delivery: [], marks: [{ at: 0, name: "laughter" }, { at: 13, name: "amusement" }] } });
    expect(res.status).toBe(200);
    expect(bodies.map((b) => b.text)).toEqual(["[laughter] Ha, that one."]);
  } finally {
    server.close();
  }
});
