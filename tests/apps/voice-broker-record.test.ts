// An app asks BOS to record a voice reference; the broker relays to the page's
// one recording, as the PARENT's app (spec 067 FR-007, FR-007a, C-3, US5;
// design ADR-9, ADR-10).
//
//   npm run test:unit -- tests/apps/voice-broker-record.test.ts
//
// The app never holds the microphone, never names who it is (the pill shows
// the installed app's name, which the parent knows), and learns why a
// recording was refused by the error's NAME — which postMessage used to drop:
// IframeApp answered `{ error: message }` and the SDK rejected `new Error(…)`,
// so "MicrophoneRefusedError" reached no app (A-8).

import { test, expect } from "@playwright/test";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";
import { brokerReply } from "../../src/components/apps/broker-reply";
import {
  _setAppRecordingForTests,
  RecordingBusyError,
  type AppRecording,
  type AppRecordingRequest,
} from "../../src/lib/voice/client/app-recording";
import { MicrophoneRefusedError } from "../../src/lib/voice/client/microphone";
import { appFrame, sdkSource } from "./_sdk-frame";

type Call = { kind: "start"; req: AppRecordingRequest } | { kind: "stop"; appId?: string } | { kind: "cancelFor"; windowId: string };
let calls: Call[];
let answer: () => Promise<{ wav: Uint8Array; durationMs: number }>;

test.beforeEach(() => {
  calls = [];
  answer = async () => ({ wav: new Uint8Array([82, 73, 70, 70, 1, 2]), durationMs: 2_000 });
  const fake: AppRecording = {
    start: (req) => {
      calls.push({ kind: "start", req });
      return answer();
    },
    stop: (appId) => void calls.push({ kind: "stop", appId }),
    cancelFor: (windowId) => void calls.push({ kind: "cancelFor", windowId }),
    state: () => null,
    subscribe: () => () => undefined,
  };
  _setAppRecordingForTests(fake);
});
test.afterEach(() => _setAppRecordingForTests(undefined));

const target = (windowId = "w1") => ({ windowId, appName: "Role Play", push: () => undefined });

test("record relays the parent's app id and name — never the frame's — and answers WAV bytes as an ArrayBuffer", async () => {
  const out = (await getVoiceBroker("roleplay").handle("voice:record", { maxSeconds: 30, appId: "evil", appName: "Not Me" }, target())) as {
    audio: ArrayBuffer;
    mimeType: string;
    durationMs: number;
  };
  expect(calls).toEqual([{ kind: "start", req: { appId: "roleplay", appName: "Role Play", windowId: "w1", maxSeconds: 30 } }]);
  expect(Object.prototype.toString.call(out.audio)).toBe("[object ArrayBuffer]");
  expect([...new Uint8Array(out.audio)]).toEqual([82, 73, 70, 70, 1, 2]);
  expect(out).toMatchObject({ mimeType: "audio/wav", durationMs: 2_000 });
});

test("stop-recording stops only this app's recording", async () => {
  await getVoiceBroker("roleplay").handle("voice:stop-recording", {}, target());
  expect(calls).toEqual([{ kind: "stop", appId: "roleplay" }]);
});

test("the app's window closing cancels its recording", () => {
  getVoiceBroker("roleplay").detachWindow("w7");
  expect(calls).toEqual([{ kind: "cancelFor", windowId: "w7" }]);
});

test("re-subscribing to speech state does not cancel a recording", async () => {
  // voice:subscribe used detachWindow to drop the window's old subscription —
  // which would now also end its recording.
  const broker = getVoiceBroker("roleplay-sub");
  await broker.handle("voice:unsubscribe", {}, target("w9"));
  expect(calls).toEqual([]);
});

test("a refusal keeps its name across postMessage: the reply carries errorName", () => {
  expect(brokerReply(4, { error: new MicrophoneRefusedError("the microphone was refused") })).toEqual({
    __bos_response: true,
    seq: 4,
    result: null,
    error: "the microphone was refused",
    errorName: "MicrophoneRefusedError",
  });
  expect(brokerReply(5, { error: new RecordingBusyError("busy") }).errorName).toBe("RecordingBusyError");
  expect(brokerReply(6, { result: { ok: true } })).toEqual({ __bos_response: true, seq: 6, result: { ok: true } });
});

test("the SDK rejects with err.name set from errorName — and a plain Error when a parent sends none", async () => {
  type Bos = { voice: { record: (o: { maxSeconds: number }) => Promise<unknown>; stopRecording: () => Promise<unknown> } };
  const app = appFrame<Bos>(await sdkSource());
  const refused = app.bos.voice.record({ maxSeconds: 10 });
  const call = app.posted.find((m) => m.method === "voice:record")!;
  expect(call.params).toEqual({ maxSeconds: 10 });
  app.deliver({ __bos_response: true, seq: call.seq, result: null, error: "the microphone was refused", errorName: "MicrophoneRefusedError" });
  const err = (await refused.then(() => null, (e: unknown) => e)) as { name?: string; message?: string };
  expect(err.name).toBe("MicrophoneRefusedError");
  expect(err.message).toBe("the microphone was refused");

  const older = app.bos.voice.stopRecording();
  app.reply("voice:stop-recording", { error: "no recording" });
  const plain = (await older.then(() => null, (e: unknown) => e)) as { name?: string };
  expect(plain.name).toBe("Error");
});
