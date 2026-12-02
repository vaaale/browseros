// An app's voice API, served by the parent frame (spec 061 FR-004, FR-017,
// C-4; design §4).
//
//   npm run test:unit -- tests/apps/voice-broker.test.ts
//
// `voice:stop` and `voice:subscribe` concern the app's OWN speech — never
// another app's, never the Assistant's — so the broker passes the PARENT's
// app id, never one the frame names. `voice:get-output` / `voice:set-output`
// are the ONE voiceOutput setting (036), changed through the one patch path of
// the voice config store, so the Assistant's speaker button sees an app's
// change and the other way round.

import { test, expect } from "@playwright/test";
import { getVoiceBroker, isVoiceBrokerMethod } from "../../src/components/apps/voice-broker";
import { _setDesktopSpeechForTests } from "../../src/lib/voice/client/desktop-speech";
import { _resetVoiceConfigForTests } from "../../src/lib/voice/client/config-store";
import type { SpeechCaller, SpeechState } from "../../src/lib/voice/client/speech-controller";

const stops: SpeechCaller[] = [];
const watchers: { caller: SpeechCaller | "any"; cb: (s: SpeechState) => void; live: boolean }[] = [];

test.beforeEach(() => {
  // The page's voice config copy is module-global: one test's load or patch
  // was the next test's starting state, and "subscribe pushes…" failed when
  // it ran after "the pushed state carries the voice output…" in one worker.
  _resetVoiceConfigForTests();
  stops.length = 0;
  watchers.length = 0;
  _setDesktopSpeechForTests({
    speak: () => undefined,
    stopAll: () => undefined,
    stopCaller: (c) => void stops.push(c),
    onState: (caller, cb) => {
      const w = { caller, cb, live: true };
      watchers.push(w);
      cb({ speaking: false });
      return () => void (w.live = false);
    },
  });
});
test.afterEach(() => {
  _setDesktopSpeechForTests(undefined);
  _resetVoiceConfigForTests();
});

function stubVoiceApi(initial: string, refuse?: string) {
  const original = globalThis.fetch;
  const patches: unknown[] = [];
  let output = initial;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if (url === "/api/voice" && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ config: { voiceOutput: output }, engines: [] }), { status: 200 });
    }
    if (url === "/api/voice" && init?.method === "PATCH") {
      const body = JSON.parse(init.body ?? "{}");
      patches.push(body);
      if (refuse) return new Response(JSON.stringify({ error: refuse }), { status: 400 });
      output = body.patch.voiceOutput;
      return new Response(JSON.stringify({ config: { voiceOutput: output } }), { status: 200 });
    }
    throw new Error(`unstubbed fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { patches, restore: () => void (globalThis.fetch = original) };
}

const window1 = () => {
  const pushed: unknown[] = [];
  return { pushed, target: { windowId: "w1", push: (m: unknown) => void pushed.push(m) } };
};

test("the namespace guard claims voice:* only", () => {
  expect(isVoiceBrokerMethod("voice:stop")).toBe(true);
  expect(isVoiceBrokerMethod("assistant:start-run")).toBe(false);
});

test("stop ends this app's own speech — the parent's app id, never one the frame names", async () => {
  const w = window1();
  await getVoiceBroker("roleplay").handle("voice:stop", { caller: { item: "someone-else" } }, w.target);
  expect(stops).toEqual([{ item: "roleplay" }]);
});

test("subscribe pushes the app's own speech state; unsubscribe and a closed window end it", async () => {
  const broker = getVoiceBroker("roleplay-sub");
  const w = window1();
  await broker.handle("voice:subscribe", {}, w.target);
  expect(watchers.map((x) => x.caller)).toEqual([{ item: "roleplay-sub" }]);
  watchers[0].cb({ speaking: true, runId: "r", messageId: "m" });
  watchers[0].cb({ speaking: false, error: "Higgs synthesis failed (HTTP 500): CUDA out of memory" });
  expect(w.pushed).toEqual([
    { __bos_voice_state: true, state: { speaking: false } },
    { __bos_voice_state: true, state: { speaking: true, runId: "r", messageId: "m" } },
    { __bos_voice_state: true, state: { speaking: false, error: "Higgs synthesis failed (HTTP 500): CUDA out of memory" } },
  ]);
  await broker.handle("voice:unsubscribe", {}, w.target);
  expect(watchers[0].live).toBe(false);

  await broker.handle("voice:subscribe", {}, w.target);
  broker.detachWindow("w1");
  expect(watchers[1].live).toBe(false);
});

test("get-output reads, and set-output changes, the ONE voice output setting", async () => {
  const api = stubVoiceApi("off");
  try {
    const broker = getVoiceBroker("roleplay-out");
    const w = window1();
    expect(await broker.handle("voice:get-output", {}, w.target)).toEqual({ voiceOutput: "off" });
    expect(await broker.handle("voice:set-output", { voiceOutput: "audio" }, w.target)).toEqual({ voiceOutput: "audio" });
    expect(api.patches).toEqual([{ patch: { voiceOutput: "audio" } }]);
    expect(await broker.handle("voice:get-output", {}, w.target)).toEqual({ voiceOutput: "audio" });
  } finally {
    api.restore();
  }
});

test("set-output refuses a value that is not a voice output mode, by name, and changes nothing", async () => {
  const api = stubVoiceApi("off");
  try {
    await expect(getVoiceBroker("roleplay-bad").handle("voice:set-output", { voiceOutput: "loud" }, window1().target)).rejects.toThrow(/voiceOutput.*loud/);
    expect(api.patches).toEqual([]);
  } finally {
    api.restore();
  }
});

test("a refused change rejects with the server's own reason", async () => {
  const api = stubVoiceApi("off", "voice settings file voice-config.json is damaged");
  try {
    await expect(getVoiceBroker("roleplay-refused").handle("voice:set-output", { voiceOutput: "audio" }, window1().target)).rejects.toThrow(/voice-config\.json is damaged/);
  } finally {
    api.restore();
  }
});

test("get-output reports a settings read that failed — never the last value this page happened to see", async () => {
  const good = stubVoiceApi("audio");
  await getVoiceBroker("roleplay-stale").handle("voice:get-output", {}, window1().target);
  good.restore();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "voice settings file voice-config.json is damaged (not valid JSON)" }), { status: 500 })) as unknown as typeof fetch;
  try {
    await expect(getVoiceBroker("roleplay-stale").handle("voice:get-output", {}, window1().target)).rejects.toThrow(/damaged/);
  } finally {
    globalThis.fetch = original;
  }
});

// ── the output switch, pushed (061 follow-up, found by the role-play item) ────
// An app that draws a speaker button must show the ONE voice output setting
// as it is now — and the Assistant's button changes it too. The pushes said
// only whether this app was speaking, so an app's button went stale the
// moment the switch was flipped anywhere else.

test("the pushed state carries the voice output, and is pushed again when anyone changes it", async () => {
  const api = stubVoiceApi("audio");
  try {
    const { patchVoiceConfig } = await import("../../src/lib/voice/client/config-store");
    const broker = getVoiceBroker("roleplay-output");
    const w = window1();
    await broker.handle("voice:subscribe", {}, w.target);
    await expect.poll(() => (w.pushed.at(-1) as { state: { output?: string } } | undefined)?.state.output).toBe("audio");

    // Switched off elsewhere — the Assistant's speaker button patches the same store.
    await patchVoiceConfig({ voiceOutput: "off" });
    expect((w.pushed.at(-1) as { state: { output?: string; speaking: boolean } }).state).toEqual({ speaking: false, output: "off" });

    // Its own speech still arrives, with the output beside it.
    watchers.at(-1)!.cb({ speaking: true, runId: "r", messageId: "m" });
    expect((w.pushed.at(-1) as { state: unknown }).state).toEqual({ speaking: true, runId: "r", messageId: "m", output: "off" });

    // Unsubscribed: no more pushes for either.
    await broker.handle("voice:unsubscribe", {}, w.target);
    const count = w.pushed.length;
    await patchVoiceConfig({ voiceOutput: "audio" });
    expect(w.pushed.length).toBe(count);
  } finally {
    api.restore();
  }
});
