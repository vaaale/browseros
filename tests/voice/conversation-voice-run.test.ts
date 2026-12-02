// A run is spoken — and taught — in its conversation's voice
// (spec 066 US1, US3 AS-1, FR-004, FR-004a, FR-005, SC-002; design ADR-4, ADR-7).
//
//   npm run test:unit -- tests/voice/conversation-voice-run.test.ts
//
// Before 066 a run knew nothing of a voice: the runs route answered
// `{ runId, steered, claimId }`, and the cue instructions a spoken run is
// taught were the GLOBAL engine's (`cue-instructions.ts`):
//
//   const engine = getVoiceEngine(cfg.ttsProvider);
//
// so a conversation spoken by higgs while OmniVoice is global would be taught
// OmniVoice's tags (C-2). Now the run reads its conversation's voice once,
// before it starts, answers it with the claim — the desktop speaks it — and
// teaches the VOICE's engine's cues.
//
// Through POST /api/assistant/runs, against a model stub that records the
// request, with stub engines A (the conversation's) and B (global) whose
// instructions are distinguishable markers.

import "../services/_stub-server-only";
import { randomUUID } from "crypto";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { installConversationOwner, installHookSetItem, hookSetCalls, resetHookSetCalls, resetItemPlugins } from "../apps/_item-fixture";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { POST as startRun } from "../../src/app/api/assistant/runs/route";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { createConversation } from "../../src/lib/assistant/conversation-store";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { setConversationVoice } from "../../src/lib/voice/conversation-voice";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import { runManager } from "../../src/lib/assistant/run-manager";

const A = `cvr-a-${process.pid}`;
const B = `cvr-b-${process.pid}`;
const C = `cvr-c-${process.pid}`;
const MARK = { [A]: "Engine A cues: [[a-sigh]].", [B]: "Engine B cues: [[b-laugh]].", [C]: "Engine C cues: [[c-hum]]." };

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let seq = 0;
let script: (index: number) => { text?: string[]; toolCalls?: { name: string; arguments: string }[]; stall?: boolean };

test.beforeEach(async () => {
  env = useTestDataDir("conversation-voice-run");
  script = () => ({ text: ["done"] });
  stub = await startModelStub((_req, i) => script(i));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: B, voiceOutput: "audio" }));
  for (const id of [A, B, C]) {
    registerVoiceEngine({
      id,
      displayName: `Engine ${id}`,
      ...(id === B ? {} : { voiceParams: [] }),
      promptInstructions: async (_cfg: unknown, voice?: { id: string }) => `${MARK[id]}${voice ? ` (voice ${voice.id})` : ""}`,
      speak: async () => ({ durationMs: 0 }),
      interrupt: async () => {},
    });
  }
  resetHookSetCalls();
});
test.afterEach(async () => {
  for (const id of [A, B, C]) unregisterVoiceEngine(id);
  // Cancelled AND waited for: a cancelled run finishes its step first, and a
  // run still composing its instructions seeds skills into whatever data dir
  // is current — the next test's, which it then outlives (the steered run
  // below stalls on purpose; tests/test-scratch.test.ts).
  await Promise.all(
    runManager()
      .listActive()
      .map((run) => {
        runManager().cancel(run.id);
        return run.done;
      }),
  );
  await resetItemPlugins();
  resetHookSetCalls();
  await stub.close();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const systemOf = (i: number) => ((stub.requests[i]!.body as { messages: { role: string; content: string }[] }).messages[0]!).content;
const agent = async () => (await createSubAgent({ name: uid("Voice probe"), description: "fixture", systemPrompt: "Be brief.", tools: [] })).id;

async function post(body: Record<string, unknown>, app?: string) {
  const res = await startRun(new NextRequest("http://localhost/api/assistant/runs", {
    method: "POST",
    headers: app ? { "x-bos-app": app } : {},
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function finished(runId: unknown) {
  await runManager().get(String(runId))?.done;
}

test("a spoken run answers its conversation's voice, and is taught the VOICE's engine's cues — not the global engine's (C-2)", async () => {
  const conversationId = await createConversation("bos", { agentId: "assistant" });
  const voice = await setConversationVoice(conversationId, { engine: A, id: "v1" }, "bos");
  const res = await post({ conversationId, agentId: await agent(), message: "hello", speak: true });
  expect(res.status).toBe(201);
  expect(res.body.claimId).toEqual(expect.any(String));
  expect(res.body.voice).toEqual(voice);
  await finished(res.body.runId);
  expect(systemOf(0)).toContain(`${MARK[A]} (voice v1)`);
  expect(systemOf(0)).not.toContain(MARK[B]);
});

test("a conversation with no voice: the global engine's cues, and voice null", async () => {
  const conversationId = await createConversation("bos", { agentId: "assistant" });
  const res = await post({ conversationId, agentId: await agent(), message: "hello", speak: true });
  expect(res.body.voice).toBeNull();
  await finished(res.body.runId);
  expect(systemOf(0)).toContain(MARK[B]);
  expect(systemOf(0)).not.toContain(MARK[A]);
});

test("an item's provider is handed the voice's engine's cues as its voiceCues block", async () => {
  const itemId = uid("cvr-item");
  await installHookSetItem(itemId, { scope: { owners: ["self"] }, provides: '"Character.\\n\\n" + blocks.voiceCues' });
  expect((await loadAllPlugins()).failed).toEqual([]);
  const conversationId = await makeItemConversations(itemId).create({ agentId: "assistant" });
  await setConversationVoice(conversationId, { engine: A, id: "v2" }, { item: itemId });
  const res = await post({ conversationId, agentId: await agent(), message: "hello", speak: true }, itemId);
  expect(res.status, String(res.body.error)).toBe(201);
  expect((res.body.voice as { id: string }).id).toBe("v2");
  await finished(res.body.runId);
  expect(hookSetCalls().find((c) => c.hook === "composeSystemPrompt")?.blocks?.voiceCues).toBe(`${MARK[A]} (voice v2)`);
});

test("a voice changed during the run leaves the running reply's prompt as it started", async () => {
  const { id: itemId } = await installConversationOwner(uid("cvr-mid"));
  const conversationId = await makeItemConversations(itemId).create({ agentId: "assistant" });
  await setConversationVoice(conversationId, { engine: A, id: "v1" }, { item: itemId });
  const file = (await conversationLocation(conversationId)).path;
  script = (i) => {
    if (i === 0) {
      // Between the run's two model turns, the voice becomes C's.
      const raw = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...raw, voice: { engine: C, id: "v9" } }));
      return { toolCalls: [{ name: "no_such_tool", arguments: "{}" }] };
    }
    return { text: ["done"] };
  };
  const res = await post({ conversationId, agentId: await agent(), message: "hello", speak: true }, itemId);
  await finished(res.body.runId);
  expect(stub.requests.length).toBeGreaterThanOrEqual(2);
  expect(systemOf(1)).toContain(MARK[A]);
  expect(systemOf(1)).not.toContain(MARK[C]);
});

test("a message steered into a running run answers voice null — it is spoken as that run already is", async () => {
  const conversationId = await createConversation("bos", { agentId: "assistant" });
  await setConversationVoice(conversationId, { engine: A, id: "v1" }, "bos");
  script = () => ({ stall: true });
  const agentId = await agent();
  const first = await post({ conversationId, agentId, message: "hello", speak: true });
  expect(first.status).toBe(201);
  const steered = await post({ conversationId, agentId, message: "and also", speak: true, mode: "steer" });
  expect(steered.status).toBe(200);
  expect(steered.body).toMatchObject({ steered: true, claimId: null, voice: null });
});

test("a damaged voice refuses the start cleanly, naming the conversation — no run is created", async () => {
  const { id: itemId } = await installConversationOwner(uid("cvr-dmg"));
  const conversationId = await makeItemConversations(itemId).create({ agentId: "assistant" });
  const file = (await conversationLocation(conversationId)).path;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), voice: { id: 3 } }));
  const res = await post({ conversationId, agentId: await agent(), message: "hello", speak: true }, itemId);
  expect(res.status).toBe(500);
  expect(String(res.body.error)).toContain(conversationId);
  expect(runManager().activeInThisProcess(conversationId)).toBeUndefined();
  expect(stub.requests).toEqual([]);
  void randomUUID;
});
