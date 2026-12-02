// BOS records a voice reference FOR an app, in its own page — one recording
// at a time, each refusal named (spec 067 FR-007, FR-007a, C-3, US5; design
// ADR-9).
//
//   npm run test:unit -- tests/voice/app-recording.test.ts
//
// An app's frame cannot use the microphone (no `allow`, and an opaque origin
// gets no getUserMedia), so role-play's clone dialog could offer no Record.
// The page store's rules, with the recorder and the clock injected — the
// recorder itself is the one Settings already uses (reference-recorder.ts).

import { test, expect } from "@playwright/test";
import {
  createAppRecording,
  RecordingBusyError,
  RecordingCancelledError,
  RecordingEmptyError,
  RecordingRequestError,
  type RecordingClock,
} from "../../src/lib/voice/client/app-recording";
import type { ReferenceRecorder } from "../../src/lib/voice/client/reference-recorder";

function fakeClock() {
  let now = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 0;
  const clock: RecordingClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++next;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (h) => void (timers = timers.filter((t) => t.id !== h)),
  };
  const advance = async (ms: number) => {
    // Let what is already resolved run first (the microphone opening).
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const until = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = until;
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { clock, advance };
}

function setup(opts: { peak?: number; open?: () => Promise<void> } = {}) {
  const { clock, advance } = fakeClock();
  const log: string[] = [];
  const recorder = async (): Promise<ReferenceRecorder> => {
    await opts.open?.();
    const startedAt = clock.now();
    log.push("opened");
    return {
      stop: async () => {
        log.push("stopped");
        return { wav: new Uint8Array([82, 73, 70, 70]), durationMs: clock.now() - startedAt, peak: opts.peak ?? 0.5 };
      },
      cancel: async () => void log.push("cancelled"),
    };
  };
  const rec = createAppRecording({ recorder, clock });
  return { rec, advance, log };
}

const ROLE_PLAY = { appId: "roleplay", appName: "Role Play", windowId: "w1" };
const settle = <T,>(p: Promise<T>) => p.then((v) => ({ ok: v }), (e: unknown) => ({ err: e as Error }));

test("it ends by itself at maxSeconds, answering the recorder's WAV and its length", async () => {
  const { rec, advance, log } = setup();
  const pending = rec.start({ ...ROLE_PLAY, maxSeconds: 3 });
  await advance(0);
  expect(rec.state()).toMatchObject({ appId: "roleplay", appName: "Role Play", windowId: "w1", startedAt: 0 });
  await advance(3_000);
  const out = await pending;
  expect([...out.wav]).toEqual([82, 73, 70, 70]);
  expect(out.durationMs).toBe(3_000);
  expect(log).toEqual(["opened", "stopped"]);
  expect(rec.state()).toBeNull();
});

test("stop() before maxSeconds answers what was recorded; only the recording app's stop counts", async () => {
  const { rec, advance } = setup();
  const pending = rec.start({ ...ROLE_PLAY, maxSeconds: 10 });
  await advance(1_500);
  rec.stop("another-app");
  expect(rec.state()).not.toBeNull();
  rec.stop("roleplay");
  expect((await pending).durationMs).toBe(1_500);
});

test("shorter than a second is no reference: RecordingEmptyError", async () => {
  const { rec, advance } = setup();
  const pending = settle(rec.start({ ...ROLE_PLAY, maxSeconds: 10 }));
  await advance(400);
  rec.stop();
  const { err } = (await pending) as { err: Error };
  expect(err).toBeInstanceOf(RecordingEmptyError);
  expect(err.name).toBe("RecordingEmptyError");
});

test("a silent recording (a muted input) is RecordingEmptyError: the recording has no sound", async () => {
  const { rec, advance } = setup({ peak: 0.0001 });
  const pending = settle(rec.start({ ...ROLE_PLAY, maxSeconds: 2 }));
  await advance(2_000);
  const { err } = (await pending) as { err: Error };
  expect(err).toBeInstanceOf(RecordingEmptyError);
  expect(err.message).toContain("the recording has no sound");
});

test("a second recording while one runs is RecordingBusyError naming the app that records", async () => {
  const { rec, advance } = setup();
  void settle(rec.start({ ...ROLE_PLAY, maxSeconds: 5 }));
  await advance(0);
  const { err } = (await settle(rec.start({ appId: "other", appName: "Other App", windowId: "w2", maxSeconds: 5 }))) as { err: Error };
  expect(err).toBeInstanceOf(RecordingBusyError);
  expect(err.message).toContain("Role Play");
});

test("its window closing cancels it: RecordingCancelledError, and the microphone is released", async () => {
  const { rec, advance, log } = setup();
  const pending = settle(rec.start({ ...ROLE_PLAY, maxSeconds: 5 }));
  await advance(1_000);
  rec.cancelFor("other-window");
  expect(rec.state()).not.toBeNull();
  rec.cancelFor("w1");
  const { err } = (await pending) as { err: Error };
  expect(err).toBeInstanceOf(RecordingCancelledError);
  expect(log).toEqual(["opened", "cancelled"]);
  expect(rec.state()).toBeNull();
});

for (const maxSeconds of [0, 61, 2.5, undefined, "5"]) {
  test(`maxSeconds ${JSON.stringify(maxSeconds)} is refused, naming 1–60`, async () => {
    const { rec, log } = setup();
    const { err } = (await settle(rec.start({ ...ROLE_PLAY, maxSeconds }))) as { err: Error };
    expect(err).toBeInstanceOf(RecordingRequestError);
    expect(err.message).toContain("1 to 60");
    expect(log, "the microphone was never opened").toEqual([]);
  });
}

test("subscribers hear it start and end; the state is null when idle", async () => {
  const { rec, advance } = setup();
  const seen: (string | null)[] = [];
  const off = rec.subscribe(() => seen.push(rec.state()?.appName ?? null));
  expect(rec.state()).toBeNull();
  const pending = rec.start({ ...ROLE_PLAY, maxSeconds: 2 });
  await advance(2_000);
  await pending;
  off();
  expect(seen).toEqual(["Role Play", null]);
});

test("a Stop while the microphone is still being opened ends the recording as soon as it is", async () => {
  let open!: () => void;
  const { rec, advance } = setup({ open: () => new Promise<void>((r) => (open = r)) });
  const pending = settle(rec.start({ ...ROLE_PLAY, maxSeconds: 10 }));
  await advance(0);
  rec.stop();
  open();
  await advance(0);
  const { err } = (await pending) as { err: Error };
  expect(err).toBeInstanceOf(RecordingEmptyError);
  expect(rec.state()).toBeNull();
});
