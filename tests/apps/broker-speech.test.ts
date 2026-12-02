// An app's run is spoken through its OWN broker, and closing the app's window
// does not end the feed the speaker relies on (spec 061 FR-003 – FR-005, C-1;
// design §3.2, D-2).
//
//   npm run test:unit -- tests/apps/broker-speech.test.ts
//
// An app-owned run is invisible to desktop code by design (059): its events
// route answers 403 without the app's `x-bos-app`, and `?all=1` leaves it out.
// Only the app's AppBroker tails it. So the speaker is one more SUBSCRIBER of
// the broker's existing run session — no second event stream, and nothing but
// the broker reads an app's run. And the broker was disposed 500 ms after the
// app's last window closed (`releaseBroker`), which would have silenced a
// reply mid-sentence: a speech subscriber now HOLDS it.

import { test, expect } from "@playwright/test";
import { getBroker, releaseBroker, retainBroker } from "../../src/components/apps/assistant-broker";
import { _setDesktopSpeechForTests } from "../../src/lib/voice/client/desktop-speech";
import type { RunSnapshot, SpeakRequest } from "../../src/lib/voice/client/speech-controller";

interface FakeStream {
  push: (event: Record<string, unknown>) => void;
}

function stubFetch(startBody: Record<string, unknown>) {
  const original = globalThis.fetch;
  const streams: FakeStream[] = [];
  const bodies: Record<string, unknown>[] = [];
  const encoder = new TextEncoder();
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if (url.includes("/events?since=")) {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
      streams.push({ push: (e) => controller.enqueue(encoder.encode(JSON.stringify(e) + "\n")) });
      return { ok: true, status: 200, body };
    }
    if (url.endsWith("/api/assistant/runs") && init?.method === "POST") {
      bodies.push(JSON.parse(init.body ?? "{}"));
      return { ok: true, status: 201, json: async () => startBody };
    }
    if (url.includes("/api/assistant/runs?conversationId=")) return { ok: true, status: 200, json: async () => ({ runId: null }) };
    throw new Error(`unstubbed fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { streams, bodies, restore: () => void (globalThis.fetch = original) };
}

const flush = (ms = 30) => new Promise<void>((r) => setTimeout(r, ms));
const target = (windowId: string) => ({ windowId, push: () => undefined });
const ev = (seq: number, e: Record<string, unknown>) => ({ seq, ts: 0, runId: "run-s", ...e });

let requests: SpeakRequest[] = [];
test.beforeEach(() => {
  requests = [];
  _setDesktopSpeechForTests({
    speak: (r) => void requests.push(r),
    stopAll: () => undefined,
    stopCaller: () => undefined,
    onState: () => () => undefined,
  });
});
test.afterEach(() => _setDesktopSpeechForTests(undefined));

test("speak is forwarded with the run, and a claimed run is handed to the speaker as the app", async () => {
  const fetches = stubFetch({ runId: "run-s", claimId: "claim-1" });
  const appId = "t-speech-app";
  const broker = retainBroker(appId);
  try {
    await broker.handle("assistant:start-run", { conversationId: "c", agentId: "a", message: "hi", speak: true }, target("w1"));
    expect(fetches.bodies[0].speak).toBe(true);
    expect(requests.map((r) => [r.runId, r.claimId, r.caller])).toEqual([["run-s", "claim-1", { item: appId }]]);
  } finally {
    releaseBroker(appId, "w1");
    fetches.restore();
  }
});

test("a run the server did not claim — voice output is off — is not spoken", async () => {
  // `speak: true` with no claim back means the server found voice output off.
  // Speaking it anyway would override the user's setting.
  const fetches = stubFetch({ runId: "run-s", claimId: null });
  const appId = "t-speech-noclaim";
  const broker = retainBroker(appId);
  try {
    await broker.handle("assistant:start-run", { conversationId: "c", agentId: "a", message: "hi", speak: true }, target("w1"));
    await broker.handle("assistant:start-run", { conversationId: "c2", agentId: "a", message: "hi" }, target("w1"));
    expect(requests).toEqual([]);
  } finally {
    releaseBroker(appId, "w1");
    fetches.restore();
  }
});

test("the speech source is the run's events, reduced to what has been said", async () => {
  const fetches = stubFetch({ runId: "run-s", claimId: "claim-2" });
  const appId = "t-speech-source";
  const broker = retainBroker(appId);
  const snaps: RunSnapshot[] = [];
  try {
    await broker.handle("assistant:start-run", { conversationId: "c", agentId: "a", message: "hi", speak: true }, target("w1"));
    await flush();
    const off = requests[0].source.subscribe((s) => snaps.push(s));
    fetches.streams[0].push(ev(1, { type: "message", message: { id: "u1", role: "user", content: "hi" } }));
    fetches.streams[0].push(ev(2, { type: "text_delta", messageId: "m1", delta: "Hello " }));
    fetches.streams[0].push(ev(3, { type: "cue", messageId: "m1", at: 6, name: "laughter" }));
    fetches.streams[0].push(ev(4, { type: "text_delta", messageId: "m1", delta: "you." }));
    fetches.streams[0].push(ev(5, { type: "message", message: { id: "m1", role: "assistant", content: "Hello you.", cues: [{ at: 6, name: "laughter" }] } }));
    fetches.streams[0].push(ev(6, { type: "run_finished", reason: "completed" }));
    await flush();
    off();
    const last = snaps.at(-1)!;
    expect(last.ended).toBe(true);
    expect(last.messages).toEqual([{ id: "m1", text: "Hello you.", cues: [{ at: 6, name: "laughter" }], final: true }]);
    expect(snaps.some((s) => s.messages[0]?.text === "Hello " && !s.messages[0].final)).toBe(true);
  } finally {
    releaseBroker(appId, "w1");
    fetches.restore();
  }
});

test("closing the app's last window does not dispose a broker the speaker still holds", async () => {
  const fetches = stubFetch({ runId: "run-s", claimId: "claim-3" });
  const appId = "t-speech-hold";
  const broker = retainBroker(appId);
  const snaps: RunSnapshot[] = [];
  try {
    await broker.handle("assistant:start-run", { conversationId: "c", agentId: "a", message: "hi", speak: true }, target("w1"));
    await flush();
    const off = requests[0].source.subscribe((s) => snaps.push(s));
    releaseBroker(appId, "w1");
    await flush(700); // past the 500 ms grace
    expect(getBroker(appId)).toBe(broker);
    fetches.streams[0].push(ev(1, { type: "text_delta", messageId: "m1", delta: "Still going." }));
    await flush();
    expect(snaps.at(-1)!.messages[0].text).toBe("Still going.");

    // The speaker lets go: now the broker goes, as it would have.
    off();
    await flush(700);
    expect(getBroker(appId)).not.toBe(broker);
  } finally {
    fetches.restore();
  }
});

// 066: the run's answer carries its conversation's voice, and the speaker is
// handed it — the desktop speaks the app's run in it (FR-005).
test("066: the run answer's voice is handed to the speaker with the run", async () => {
  const voice = { engine: "higgs-tts", id: "mira", label: "Mira", engineLabel: "Higgs Audio v3" };
  const fetches = stubFetch({ runId: "run-s", claimId: "claim-1", voice });
  const appId = "t-speech-voice";
  const broker = retainBroker(appId);
  try {
    await broker.handle("assistant:start-run", { conversationId: "c", agentId: "a", message: "hi", speak: true }, target("w1"));
    expect(requests.map((r) => r.voice)).toEqual([voice]);
  } finally {
    releaseBroker(appId, "w1");
    fetches.restore();
  }
});
