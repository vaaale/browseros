// An app's voice-reference recording, made by BOS in its own page (067 FR-007,
// FR-007a, C-3; design ADR-9). The app never holds the microphone: it asks
// (`__bos.voice.record`), BOS records through the one recorder behind the
// topbar pill that names the app, and the app gets WAV bytes when it ends.
//
// One recording at a time per desktop. Framework-free page store; the
// recorder and the clock are injectable, so the rules are tested without a
// browser (tests/voice/app-recording.test.ts).

import { startReferenceRecording, type ReferenceRecorder } from "./reference-recorder";

/** The longest recording BOS makes for an app — its cap, not an engine's
 *  clone limit (that is the engine's own refusal, at clone time). */
export const MAX_RECORDING_SECONDS = 60;
/** Shorter than this, a recording is no reference. */
export const MIN_RECORDING_MS = 1_000;
/** A peak below this (of full scale) is a muted or absent input. */
export const SILENCE_PEAK = 1 / 1000;

/** The request is wrong in itself — `maxSeconds` out of range. */
export class RecordingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingRequestError";
  }
}

/** Another app's recording is in progress. */
export class RecordingBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingBusyError";
  }
}

/** The recording has no sound, or is too short to be a reference. */
export class RecordingEmptyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingEmptyError";
  }
}

/** The app's window closed while it recorded: discarded, nobody to answer. */
export class RecordingCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingCancelledError";
  }
}

/** Who BOS is recording for — what the pill draws. */
export interface AppRecordingState {
  appId: string;
  appName: string;
  windowId: string;
  startedAt: number;
}

export interface AppRecordingRequest {
  appId: string;
  /** The installed manifest's name — the PARENT's, never the frame's. */
  appName: string;
  windowId: string;
  maxSeconds: unknown;
}

export interface AppRecordingResult {
  wav: Uint8Array;
  durationMs: number;
}

export interface RecordingClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AppRecording {
  /** Record for an app until `maxSeconds`, or until stopped. */
  start(req: AppRecordingRequest): Promise<AppRecordingResult>;
  /** End the recording now — the pill's Stop, or the app's. With `appId`, only
   *  that app's. The recording's `start` answers what was recorded. */
  stop(appId?: string): void;
  /** The window closed: discard its recording. */
  cancelFor(windowId: string): void;
  state(): AppRecordingState | null;
  subscribe(cb: () => void): () => void;
}

const systemClock: RecordingClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface Active {
  state: AppRecordingState;
  maxMs: number;
  recorder?: ReferenceRecorder;
  timer?: unknown;
  /** Stop was asked before the microphone had opened. */
  stopAsked: boolean;
  over: boolean;
  resolve: (r: AppRecordingResult) => void;
  reject: (e: Error) => void;
}

export function createAppRecording(deps: { recorder?: () => Promise<ReferenceRecorder>; clock?: RecordingClock } = {}): AppRecording {
  const open = deps.recorder ?? startReferenceRecording;
  const clock = deps.clock ?? systemClock;
  const listeners = new Set<() => void>();
  let active: Active | null = null;
  /** What the pill draws: only once the microphone is open and recording. */
  let shown: AppRecordingState | null = null;

  const publish = (next: AppRecordingState | null) => {
    shown = next;
    for (const l of listeners) l();
  };

  /** The recording is over, one way or another: the slot is free again. */
  const release = (a: Active) => {
    a.over = true;
    if (a.timer !== undefined) clock.clearTimeout(a.timer);
    if (active === a) active = null;
    if (shown) publish(null);
  };

  const finish = async (a: Active) => {
    if (a.over) return;
    if (!a.recorder) {
      a.stopAsked = true;
      return;
    }
    release(a);
    let recording;
    try {
      recording = await a.recorder.stop();
    } catch (err) {
      a.reject(err as Error);
      return;
    }
    if (recording.durationMs < MIN_RECORDING_MS) {
      a.reject(new RecordingEmptyError(`the recording is ${(recording.durationMs / 1000).toFixed(1)} s — shorter than the ${MIN_RECORDING_MS / 1000} s a reference needs`));
    } else if (recording.peak < SILENCE_PEAK) {
      a.reject(new RecordingEmptyError("the recording has no sound — is the microphone muted, or the wrong input selected?"));
    } else {
      a.resolve({ wav: recording.wav, durationMs: recording.durationMs });
    }
  };

  return {
    start(req) {
      const max = req.maxSeconds;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_RECORDING_SECONDS) {
        return Promise.reject(new RecordingRequestError(`maxSeconds must be a whole number of seconds from 1 to ${MAX_RECORDING_SECONDS}, not ${JSON.stringify(max)}`));
      }
      if (active) return Promise.reject(new RecordingBusyError(`BOS is already recording for ${active.state.appName} — one recording at a time`));
      return new Promise<AppRecordingResult>((resolve, reject) => {
        const a: Active = {
          state: { appId: req.appId, appName: req.appName, windowId: req.windowId, startedAt: clock.now() },
          maxMs: max * 1000,
          stopAsked: false,
          over: false,
          resolve,
          reject,
        };
        // The slot is taken at once, so a second request cannot slip in while
        // the browser asks the user for the microphone.
        active = a;
        open().then(
          (recorder) => {
            if (a.over) {
              // Cancelled while it opened: release the microphone, nobody waits.
              void recorder.cancel().then(undefined, (err: Error) => console.warn("[voice] a cancelled recording could not release the microphone:", err.message));
              return;
            }
            a.recorder = recorder;
            a.state = { ...a.state, startedAt: clock.now() };
            if (a.stopAsked) return void finish(a);
            a.timer = clock.setTimeout(() => void finish(a), a.maxMs);
            publish(a.state);
          },
          (err: Error) => {
            release(a);
            reject(err);
          },
        );
      });
    },
    stop(appId) {
      if (active && (!appId || appId === active.state.appId)) void finish(active);
    },
    cancelFor(windowId) {
      const a = active;
      if (!a || a.state.windowId !== windowId) return;
      release(a);
      if (a.recorder) {
        void a.recorder.cancel().then(undefined, (err: Error) => console.warn("[voice] a cancelled recording could not release the microphone:", err.message));
      }
      a.reject(new RecordingCancelledError(`the recording for ${a.state.appName} was cancelled: its window closed`));
    },
    state: () => shown,
    subscribe(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
  };
}

let page: AppRecording | undefined;

/** Replace the page's recording — for the test harness only. */
export function _setAppRecordingForTests(recording: AppRecording | undefined): void {
  page = recording;
}

/** The page's one app recording. */
export function appRecording(): AppRecording {
  page ??= createAppRecording();
  return page;
}

/** The pill's words (067 FR-007a, mockup screen 1): "Recording for Role Play ·
 *  0:07". */
export function recordingLabel(state: Pick<AppRecordingState, "appName" | "startedAt">, now: number): string {
  const sec = Math.max(0, Math.floor((now - state.startedAt) / 1000));
  return `Recording for ${state.appName} · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
