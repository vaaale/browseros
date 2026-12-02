// The engine's cue instructions are an instruction block, `voiceCues`
// (spec 061 US4, FR-012, FR-013, SC-004; design §2.4).
//
//   npm run test:unit -- tests/assistant/voice-cues-block.test.ts
//
// They reached a run only as the `voice-mode` hook's `extendSystemPrompt`
// contribution, scoped to BOS's own chats — so an app's run (a role-play
// character) was never taught the active engine's cues — and they were not one
// of the blocks an item's `composeSystemPrompt` is handed, so an item composing
// its own prompt could not place them. src/lib/agent/instructions.ts said so:
//
//   NOT a block: the voice engine's cue instructions. Those arrive as an
//   `extendSystemPrompt` contribution from the voice plugin …
//
// Driven through the product path: a real `startAssistantRun` against a model
// stub that records the request, an installed item whose provider records its
// blocks, and the real voice-mode hook.

import "../services/_stub-server-only";
import { randomUUID } from "crypto";
import { writeFileSync } from "fs";
import { join } from "path";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { installHookSetItem, hookSetCalls, resetHookSetCalls, resetItemPlugins } from "../apps/_item-fixture";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { globalRunHooks, unregisterRunHooks } from "../../src/lib/assistant/hooks";
import { registerVoiceModeHook } from "../../src/lib/voice/voice-hook";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";

const MARKER = "Use [[sigh]] to sigh.";
const ENGINE = `voice-cues-engine-${process.pid}`;

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let hadVoiceMode = false;
let seq = 0;

test.beforeEach(async () => {
  env = useTestDataDir("voice-cues-block");
  stub = await startModelStub(() => ({ text: ["done"] }));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
  registerVoiceEngine({ id: ENGINE, displayName: "Cue probe", promptInstructions: async () => MARKER, speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  hadVoiceMode = globalRunHooks().some((s) => s.id === "voice-mode");
  registerVoiceModeHook();
  resetHookSetCalls();
});
test.afterEach(async () => {
  if (!hadVoiceMode) unregisterRunHooks("voice-mode");
  unregisterVoiceEngine(ENGINE);
  await resetItemPlugins();
  resetHookSetCalls();
  await stub.close();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const voice = (voiceOutput: "off" | "audio") => writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: ENGINE, voiceOutput }));
const systemOf = (i: number) => ((stub.requests[i].body as { messages: { role: string; content: string }[] }).messages[0]).content;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function agent() {
  return createSubAgent({ name: uid("Cue probe"), description: "fixture", systemPrompt: "Be brief.", tools: [] });
}

test("an app's run hands its item's provider the engine's instructions as the voiceCues block", async () => {
  voice("audio");
  const itemId = uid("cue-item");
  await installHookSetItem(itemId, { scope: { owners: ["self"] }, provides: '"Character.\\n\\n" + blocks.voiceCues' });
  const { failed } = await loadAllPlugins();
  expect(failed).toEqual([]);

  const { run } = await startAssistantRun({ conversationId: `app.${itemId}.${randomUUID()}`, agentId: (await agent()).id, message: "hello" });
  await run.done;

  const provided = hookSetCalls().find((c) => c.hook === "composeSystemPrompt");
  expect(provided?.blocks?.voiceCues).toBe(MARKER);
  // Placed where the item put it, and nowhere else.
  expect(count(systemOf(0), MARKER)).toBe(1);
  expect(systemOf(0).startsWith(`Character.\n\n${MARKER}`)).toBe(true);
});

test("a BOS chat carries the engine's instructions exactly once (SC-004)", async () => {
  voice("audio");
  const { run } = await startAssistantRun({ conversationId: uid("c-cues"), agentId: (await agent()).id, message: "hello" });
  await run.done;
  const system = systemOf(0);
  expect(count(system, MARKER)).toBe(1);
  // The Assistant's own voice guidance is still there, after the block.
  expect(system.indexOf("[VOICE MODE: active")).toBeGreaterThan(system.indexOf(MARKER));
});

test("voice output off: the block is empty, and no run is taught cues", async () => {
  voice("off");
  const itemId = uid("cue-item");
  await installHookSetItem(itemId, { scope: { owners: ["self"] }, provides: '"Character.\\n\\n" + blocks.voiceCues' });
  await loadAllPlugins();
  const { run } = await startAssistantRun({ conversationId: `app.${itemId}.${randomUUID()}`, agentId: (await agent()).id, message: "hello" });
  await run.done;
  expect(hookSetCalls().find((c) => c.hook === "composeSystemPrompt")?.blocks?.voiceCues).toBe("");
  expect(systemOf(0)).not.toContain(MARKER);
});

test("a run that is never spoken — a delegation — is not taught cues", async () => {
  voice("audio");
  const sub = await agent();
  await runSubAgent(sub, "hello");
  expect(stub.requests.length).toBeGreaterThan(0);
  expect(systemOf(0)).not.toContain(MARKER);
});
