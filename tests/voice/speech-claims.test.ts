// Every assistant message of a chat run settles its speech exactly once, and
// nothing waits for a browser that is gone (spec 061 US3, FR-007 – FR-011;
// design §2.1 – §2.3).
//
//   npm run test:unit -- tests/voice/speech-claims.test.ts
//
// Speech happened only in the browser and nothing reported back, so an item's
// plugin — which runs on the server, where its image pipeline is — could not
// know whether a reply had been spoken (the role-play item's NFR-2a: an image
// is made only after its reply's speech). A signal that depended on a browser
// remembering to send it would leave work waiting forever when the tab closed.
//
// Driven through the product path: POST /api/assistant/runs with `speak`, the
// claim routes the desktop calls, and an INSTALLED item whose hook set observes
// `onSpeechSettled` for its own conversations. The lease's clock is injected.

import "../services/_stub-server-only";
import { randomUUID } from "crypto";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runManager } from "../../src/lib/assistant/run-manager";
import { POST as startRun } from "../../src/app/api/assistant/runs/route";
import { POST as renew } from "../../src/app/api/voice/claims/renew/route";
import { POST as settle } from "../../src/app/api/voice/claims/settle/route";
import { SPEECH_CLAIM_RETENTION_MS, SPEECH_CLAIM_TTL_MS, _setSpeechClockForTests } from "../../src/lib/voice/speech-claims";

interface Heard {
  set: string;
  conversationId: string;
  messageId: string;
  outcome: string;
  error?: string;
}
const heard = (): Heard[] => ((globalThis as { __bosSpeechHeard?: Heard[] }).__bosSpeechHeard ??= []);

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;
let now = 1_000_000;
const timers: { at: number; fn: () => void }[] = [];

test.beforeEach(() => {
  env = useTestDataDir("speech-claims");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  (globalThis as { __bosSpeechHeard?: Heard[] }).__bosSpeechHeard = [];
  now = 1_000_000;
  timers.length = 0;
  _setSpeechClockForTests({
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return () => timers.splice(timers.indexOf(t), 1);
    },
  });
});
test.afterEach(async () => {
  _setSpeechClockForTests(undefined);
  await resetItemPlugins();
  (globalThis as { __bosSpeechHeard?: Heard[] }).__bosSpeechHeard = [];
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

/** Move the injected clock, firing what falls due. */
function advance(ms: number) {
  now += ms;
  for (const t of [...timers].sort((a, b) => a.at - b.at)) {
    if (t.at <= now && timers.includes(t)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  }
}

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const voice = (voiceOutput: "off" | "audio") => writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ voiceOutput }));

/** An item that listens to its own conversations' speech, and its app's caller header. */
async function listeningItem(): Promise<{ id: string; headers: Record<string, string> }> {
  const id = uid("speech-item");
  await installOwnItem({
    id,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "speech", scope: { owners: ["self"] }, hooks: {
      onSpeechSettled: async (s, ctx) => { (globalThis.__bosSpeechHeard ??= []).push({ set: id, conversationId: ctx.conversationId, ...s }); },
    } });
  } };`,
  });
  const { failed } = await loadAllPlugins();
  expect(failed).toEqual([]);
  return { id, headers: { "x-bos-app": id } };
}

const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://local${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** A chat run in the item's own conversation, two assistant messages long
 *  (a tool step and its answer would be the same: each settles). */
async function run(item: { id: string; headers: Record<string, string> }, opts: { speak?: boolean; turns?: unknown[] } = {}) {
  const agent = await createSubAgent({ name: uid("Speaker"), description: "fixture", systemPrompt: "x", tools: [] });
  const conversationId = `app.${item.id}.${randomUUID()}`;
  const turns = opts.turns ?? [{ text: "Hello there. How are you?" }];
  const res = await startRun(json("/api/assistant/runs", {
    conversationId,
    agentId: agent.id,
    message: `@@e2e ${JSON.stringify({ turns })}`,
    ...(opts.speak === undefined ? {} : { speak: opts.speak }),
  }, item.headers));
  const body = (await res.json()) as { runId: string; claimId: string | null; error?: string };
  expect(res.status, body.error).toBe(201);
  const r = runManager().get(body.runId)!;
  return { conversationId, runId: body.runId, claimId: body.claimId, done: () => r.done!, run: r };
}
const assistantIds = (r: { run: { events: { type: string; message?: { id: string; role: string } }[] } }) =>
  r.run.events.filter((e) => e.type === "message" && e.message!.role === "assistant").map((e) => e.message!.id);

const report = (claimId: string, messageId: string, outcome: string, headers: Record<string, string>, error?: string) =>
  settle(json("/api/voice/claims/settle", { claimId, messageId, outcome, ...(error ? { error } : {}) }, headers));

test("spoken: the desktop's report reaches the item, once", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item, { speak: true });
  expect(r.claimId).toMatch(/^[0-9a-f-]{36}$/);
  await r.done();
  const [id] = assistantIds(r);

  expect((await report(r.claimId!, id, "spoken", item.headers)).status).toBe(200);
  // A second report of the same message — two reports race at a stop — is answered, and changes nothing.
  const again = await report(r.claimId!, id, "stopped", item.headers);
  expect(await again.json()).toEqual({ already: "spoken" });
  expect(heard()).toEqual([{ set: item.id, conversationId: r.conversationId, messageId: id, outcome: "spoken" }]);
});

test("stopped and failed are reported as the desktop said, with the engine's error", async () => {
  voice("audio");
  const item = await listeningItem();
  const a = await run(item, { speak: true });
  await a.done();
  const b = await run(item, { speak: true });
  await b.done();
  await report(a.claimId!, assistantIds(a)[0], "stopped", item.headers);
  await report(b.claimId!, assistantIds(b)[0], "failed", item.headers, "Higgs synthesis failed (HTTP 500): CUDA out of memory");
  expect(heard().map((h) => [h.outcome, h.error])).toEqual([
    ["stopped", undefined],
    ["failed", "Higgs synthesis failed (HTTP 500): CUDA out of memory"],
  ]);
});

test("not-spoken: a run nobody asked to speak settles when it ends", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item);
  expect(r.claimId).toBeNull();
  await r.done();
  await expect.poll(() => heard().map((h) => [h.messageId, h.outcome])).toEqual([[assistantIds(r)[0], "not-spoken"]]);
});

test("not-spoken: voice output off — speak is honoured as 'nobody will', not refused", async () => {
  voice("off");
  const item = await listeningItem();
  const r = await run(item, { speak: true });
  expect(r.claimId).toBeNull();
  await r.done();
  await expect.poll(() => heard().map((h) => h.outcome)).toEqual(["not-spoken"]);
});

test("a claim whose desktop goes quiet settles its unspoken messages stopped — those after the lapse too", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item, { speak: true, turns: [{ text: "One.", deltas: 4, delayMs: 30 }] });
  // Renewed once while the reply streams…
  expect(await (await renew(json("/api/voice/claims/renew", { claimIds: [r.claimId] }, item.headers))).json()).toEqual({ renewed: [r.claimId], unknown: [] });
  // …then the tab closes: no more renewals, and the lease lapses before the run ends.
  advance(SPEECH_CLAIM_TTL_MS + 1);
  await r.done();
  await expect.poll(() => heard().map((h) => [h.outcome, h.error])).toEqual([["stopped", "speech ended: the desktop went away"]]);
  // A desktop that comes back late is told what was decided, and changes nothing…
  expect(await (await report(r.claimId!, assistantIds(r)[0], "spoken", item.headers)).json()).toEqual({ already: "stopped" });
  expect(heard()).toHaveLength(1);
  // …and its claim is not renewable any more.
  expect(await (await renew(json("/api/voice/claims/renew", { claimIds: [r.claimId] }, item.headers))).json()).toEqual({ renewed: [], unknown: [r.claimId] });
  // After the retention, it is forgotten.
  advance(SPEECH_CLAIM_RETENTION_MS + 1);
  expect((await report(r.claimId!, assistantIds(r)[0], "spoken", item.headers)).status).toBe(404);
});

test("renewals keep a claim alive past its TTL", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item, { speak: true });
  await r.done();
  for (let i = 0; i < 5; i++) {
    advance(SPEECH_CLAIM_TTL_MS / 2);
    await renew(json("/api/voice/claims/renew", { claimIds: [r.claimId] }, item.headers));
  }
  expect(heard()).toEqual([]);
  await report(r.claimId!, assistantIds(r)[0], "spoken", item.headers);
  expect(heard().map((h) => h.outcome)).toEqual(["spoken"]);
});

test("only the run's own caller may renew or settle its claim", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item, { speak: true });
  await r.done();
  const stranger = { "x-bos-app": "someone-else" };
  expect((await renew(json("/api/voice/claims/renew", { claimIds: [r.claimId] }, stranger))).status).toBe(403);
  expect((await report(r.claimId!, assistantIds(r)[0], "spoken", stranger)).status).toBe(403);
  expect((await report(r.claimId!, assistantIds(r)[0], "spoken", {})).status).toBe(403);
  expect(heard()).toEqual([]);
});

test("an unknown claim is named in the renewal's answer; a bad outcome is refused by name", async () => {
  voice("audio");
  const item = await listeningItem();
  const r = await run(item, { speak: true });
  await r.done();
  const missing = randomUUID();
  expect(await (await renew(json("/api/voice/claims/renew", { claimIds: [missing] }, item.headers))).json()).toEqual({ renewed: [], unknown: [missing] });
  const bad = await report(r.claimId!, assistantIds(r)[0], "loud", item.headers);
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toMatch(/outcome.*loud/);
});

test("another item hears nothing of this item's speech", async () => {
  voice("audio");
  const item = await listeningItem();
  const other = await listeningItem();
  const r = await run(item);
  await r.done();
  await expect.poll(() => heard().length).toBe(1);
  expect(heard().every((h) => h.set === item.id)).toBe(true);
  expect(other.id).not.toBe(item.id);
});
