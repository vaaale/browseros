// The desktop's ONE speaker (spec 061 FR-001 – FR-004a; design §3.1).
// Framework-free, with the engine call, the player and the server calls
// injected, so its ordering rules are tested without a browser.
//
// Speech used to belong to a chat window (useVoice), and two windows each had
// a speaker of their own — "two producers of the same output will disagree"
// (docs/dev/design-heuristics.md). Here there is one queue for the desktop:
//
//   - REQUESTS ARE SERVED IN ORDER (C-2). The head request's segments go to
//     the one SpeechQueue; later requests keep segmenting as their text
//     streams and buffer what is ready, until it is their turn.
//   - EVERY MESSAGE SETTLES ONCE: `spoken` when it is final and its last
//     segment has played (at once, when it has nothing to read), `failed`
//     with the engine's message, `stopped` on a stop. A claimed request
//     reports each to the server, which tells the items (061 FR-007).
//   - A STOP SETTLES WHAT PLAYS AND WHAT WAITS. A stopped request stays known
//     until its run ends, so what the run says afterwards settles `stopped`
//     too rather than being left for the lease to time out.
//   - LEASES are renewed for every claim held, playing or waiting. If a
//     report cannot be delivered, its request stops renewing: the lease then
//     lapses and the server settles the rest `stopped` — the server-side end
//     every outcome has (FR-011).

import type { CueSpec, SpeechCue } from "@/lib/cues/cues";
import { MessageSegmenter, type SpeechSegment } from "../segments";
import type { ConversationVoice, SpeakMode } from "../types";
import type { SpeechOutcome, SpeechSettlement } from "../speech-settlement";
import { SpeechQueue, type PlayProgress } from "./speech-queue";

export type SpeechCaller = "bos" | { item: string };

export interface SpokenMessage {
  id: string;
  /** Clean content so far (it only grows). */
  text: string;
  cues: SpeechCue[];
  final: boolean;
}

/** What a run has said so far. A source reports SNAPSHOTS, not deltas, so a
 *  late subscriber loses nothing (the segmenter takes the whole text). */
export interface RunSnapshot {
  messages: SpokenMessage[];
  ended: boolean;
}

export interface RunSpeechSource {
  subscribe(cb: (snapshot: RunSnapshot) => void): () => void;
}

export interface SpeakRequest {
  runId: string;
  /** Null: nobody on the server waits on this run's speech (it settled, or
   *  will settle, `not-spoken` there), so nothing is reported. */
  claimId: string | null;
  caller: SpeechCaller;
  source: RunSpeechSource;
  /** The conversation's voice, as the run's start answered it (066 ADR-4):
   *  every segment of this request is synthesized in it. Null: the global
   *  voice. */
  voice: ConversationVoice | null;
  /** Which of its words are spoken. Absent: Settings → Voice's "speak" mode,
   *  as for every conversation. A PREVIEW says `"all"`: it is a sample the user
   *  asked to hear, and "quoted" would filter one with no quotes down to
   *  nothing — no request at all. */
  speak?: SpeakMode;
}

export interface SpeechState {
  /** A clip of this caller's is PLAYING now. */
  speaking: boolean;
  /** This caller has speech playing OR waiting — synthesizing, between
   *  segments, or queued behind another caller's: what `stop()` would silence
   *  (061 FR-021a). `speaking` alone is false at every one of those moments. */
  pending: boolean;
  runId?: string;
  messageId?: string;
  /** The last failure, with the engine's message. */
  error?: string;
  /** That failure is the conversation's VOICE — its engine is gone, or takes
   *  no voice (066 C-3): said as "Not spoken: …", not as a TTS error. */
  voiceFailure?: true;
  /** Whose speech the failure is: the run and message that failed. `runId` and
   *  `messageId` above name only what is PLAYING, and are gone by the time a
   *  failure is reported, so an app with two chats could not tell which one's
   *  voice failed (role-play R4). */
  failedRunId?: string;
  failedMessageId?: string;
}

/** A segment not synthesized because of its voice (066 ADR-6) — the TTS
 *  route's `voiceFailure` answer. */
export class VoiceFailureError extends Error {
  readonly voiceFailure = true;
  constructor(message: string) {
    super(message);
    this.name = "VoiceFailureError";
  }
}

export interface SpeechControllerDeps<Clip> {
  /** `voice`: the segment's job's (066) — null for the global voice. */
  synthesize(segment: SpeechSegment, voice: ConversationVoice | null, signal: AbortSignal): Promise<Clip>;
  /** Resolves when the clip has PLAYED; `progress` says when all of it is on
   *  the timeline and when it starts sounding (070 design D-9). */
  play(clip: Clip, signal: AbortSignal, progress: PlayProgress): Promise<void>;
  /** A clip's synthesis is complete — a stream has ended (070 FR-011). */
  complete?(clip: Clip): Promise<void>;
  renew(caller: SpeechCaller, claimIds: string[]): Promise<{ unknown: string[] }>;
  settle(caller: SpeechCaller, claimId: string, settlement: SpeechSettlement): Promise<void>;
  /** The cue vocabulary of `engine` — a job's voice's engine — or of the
   *  global engine when `undefined` (066 FR-004a). */
  vocabulary(engine: string | undefined): readonly CueSpec[];
  speakMode(): SpeakMode;
  /** Call `fn` every `ms`; returns a stop. */
  every(ms: number, fn: () => void): () => void;
  /** A report the server did not take, with its cause. */
  reportFailure(what: string, err: Error): void;
  /** Tell the engine to stop what it is doing (a GPU mid-synthesis, an
   *  avatar mid-sentence) — the queue only stops listening to it. */
  interrupt(engine: string | undefined): void;
}

export const SPEECH_RENEW_INTERVAL_MS = 4_000;

const callerKey = (c: SpeechCaller) => (c === "bos" ? "bos" : `item:${c.item}`);
/** A request made before 066 carried no voice: the global one. */
const voiceOf = (job: { request: SpeakRequest }): ConversationVoice | null => job.request.voice ?? null;

interface MessageState {
  segmenter: MessageSegmenter;
  /** Segments handed out (queued or buffered) and not yet played. */
  pending: number;
  final: boolean;
  /** The run ended without finalizing it — a cancelled stream, discarded by
   *  the run. What was already handed out still plays; it settles `stopped`,
   *  locally only: the server never knew the message, so there is nothing to
   *  report to it. */
  discarded: boolean;
  settled: SpeechOutcome | null;
  error?: string;
  /** Told to the server. A message is reported only once it is FINAL — the
   *  server learns of it from the run's own `message` event — so one stopped
   *  mid-stream waits for that. */
  reported: boolean;
}

interface Job {
  request: SpeakRequest;
  messages: Map<string, MessageState>;
  /** Ready segments of a request that is not yet the head. */
  buffered: { messageId: string; segment: SpeechSegment }[];
  ended: boolean;
  stopped: boolean;
  /** The server does not (or can no longer be told to) wait on this claim. */
  unreported: boolean;
  unsubscribe: () => void;
}

interface Listener {
  caller: SpeechCaller | "any";
  cb: (state: SpeechState) => void;
}

export class SpeechController<Clip> {
  private jobs: Job[] = [];
  private head: Job | null = null;
  private playing: { job: Job; messageId: string } | null = null;
  private readonly errors = new Map<string, { message: string; voiceFailure: boolean; runId: string; messageId: string }>();
  private readonly listeners = new Set<Listener>();
  private stopRenewing: (() => void) | null = null;
  private readonly queue: SpeechQueue<Clip, ConversationVoice | null>;

  constructor(private readonly deps: SpeechControllerDeps<Clip>) {
    this.queue = new SpeechQueue<Clip, ConversationVoice | null>({
      synthesize: (segment, signal, voice) => deps.synthesize(segment, voice, signal),
      play: (clip, signal, progress) => deps.play(clip, signal, progress),
      ...(deps.complete ? { complete: (clip: Clip) => deps.complete!(clip) } : {}),
      onPlaying: (messageId) => {
        if (this.head) this.playing = { job: this.head, messageId };
        this.emit();
      },
      onPlayed: (messageId) => this.played(messageId),
      onError: (err, _segment, messageId) => this.failed(messageId, err),
      onIdle: () => {
        this.playing = null;
        this.emit();
      },
    });
  }

  /** Speak a run's replies, after every request made before this one. */
  speak(request: SpeakRequest): void {
    if (this.jobs.some((j) => j.request.runId === request.runId)) return;
    const job: Job = { request, messages: new Map(), buffered: [], ended: false, stopped: false, unreported: false, unsubscribe: () => undefined };
    this.jobs.push(job);
    this.ensureRenewing();
    this.advance();
    job.unsubscribe = request.source.subscribe((snapshot) => this.onSnapshot(job, snapshot));
    // Pending from the moment it is asked for (FR-021a) — before any of it plays.
    this.emit();
  }

  /** Barge-in, the speaker button, voice output switched off: everything. */
  stopAll(): void {
    this.cut();
    for (const job of [...this.jobs]) this.stopJob(job);
    this.emit();
  }

  /** An app's `voice.stop()` — its own requests only. */
  stopCaller(caller: SpeechCaller): void {
    const key = callerKey(caller);
    const mine = this.jobs.filter((j) => callerKey(j.request.caller) === key);
    if (!mine.length) return;
    if (this.head && mine.includes(this.head)) this.cut();
    for (const job of mine) this.stopJob(job);
    this.advance();
    this.emit();
  }

  onState(caller: SpeechCaller | "any", cb: (state: SpeechState) => void): () => void {
    const listener = { caller, cb };
    this.listeners.add(listener);
    cb(this.stateFor(caller));
    return () => void this.listeners.delete(listener);
  }

  /** Stop the head request's speech, here and at the engine. */
  private cut(): void {
    const wasSpeaking = this.queue.busy;
    // The engine SPEAKING is the head's voice's — a stop must reach it, not
    // the global engine, which may be idle (066 ADR-5).
    const engine = this.head?.request.voice?.engine;
    this.queue.stop();
    this.head = null;
    this.playing = null;
    if (wasSpeaking) this.deps.interrupt(engine);
  }

  // ── the request at the head ──────────────────────────────────────────────

  /** Make the first live request the head, handing it its buffered segments. */
  private advance(): void {
    while (!this.head) {
      const next = this.jobs.find((j) => !j.stopped);
      if (!next) return;
      this.head = next;
      for (const { messageId, segment } of next.buffered.splice(0)) this.queue.enqueue(messageId, segment, voiceOf(next));
      // A head with nothing left to say is done at once.
      this.check(next);
    }
  }

  private onSnapshot(job: Job, snapshot: RunSnapshot): void {
    if (!this.jobs.includes(job)) return;
    for (const m of snapshot.messages) {
      let st = job.messages.get(m.id);
      if (!st) {
        st = { segmenter: new MessageSegmenter(this.deps.vocabulary(job.request.voice?.engine), { speak: job.request.speak ?? this.deps.speakMode() }), pending: 0, final: false, discarded: false, settled: null, reported: false };
        job.messages.set(m.id, st);
      }
      if (st.settled) {
        if (m.final && !st.final) {
          st.final = true;
          this.report(job, m.id);
        }
        continue;
      }
      st.final = m.final;
      if (job.stopped) {
        this.settle(job, m.id, "stopped");
        continue;
      }
      for (const segment of st.segmenter.update(m.text, m.cues, m.final)) {
        st.pending++;
        if (job === this.head) this.queue.enqueue(m.id, segment, voiceOf(job));
        else job.buffered.push({ messageId: m.id, segment });
      }
    }
    job.ended = snapshot.ended;
    if (job.ended) {
      for (const st of job.messages.values()) {
        if (!st.final && !st.settled) {
          st.final = true;
          st.discarded = true;
        }
      }
    }
    this.check(job);
  }

  private played(messageId: string): void {
    const job = this.head;
    const st = job?.messages.get(messageId);
    if (!job || !st) return;
    st.pending = Math.max(0, st.pending - 1);
    this.check(job);
  }

  private failed(messageId: string, err: Error): void {
    const job = this.head;
    if (!job?.messages.has(messageId)) return;
    // The queue has dropped the rest of this message: speech never skips
    // ahead past a gap the user cannot see.
    job.messages.get(messageId)!.pending = 0;
    this.errors.set(callerKey(job.request.caller), { message: err.message, voiceFailure: (err as Partial<VoiceFailureError>).voiceFailure === true, runId: job.request.runId, messageId });
    this.settle(job, messageId, "failed", err.message);
    this.check(job);
    this.emit();
  }

  /** Settle what is finished; retire a job that is over. */
  private check(job: Job): void {
    for (const [id, st] of job.messages) {
      if (!st.settled && st.final && st.pending === 0) this.settle(job, id, st.discarded ? "stopped" : "spoken");
    }
    this.retireIfDone(job);
  }

  private retireIfDone(job: Job): void {
    if (!job.ended || [...job.messages.values()].some((st) => !st.settled)) return;
    this.retire(job);
  }

  private retire(job: Job): void {
    job.unsubscribe();
    this.jobs = this.jobs.filter((j) => j !== job);
    if (this.head === job) this.head = null;
    this.advance();
    if (!this.jobs.length) {
      this.stopRenewing?.();
      this.stopRenewing = null;
    }
    this.emit();
  }

  private stopJob(job: Job): void {
    job.stopped = true;
    job.buffered = [];
    for (const [id, st] of job.messages) if (!st.settled) this.settle(job, id, "stopped");
    this.retireIfDone(job);
  }

  private settle(job: Job, messageId: string, outcome: SpeechOutcome, error?: string): void {
    const st = job.messages.get(messageId)!;
    st.settled = outcome;
    if (error) st.error = error;
    this.report(job, messageId);
  }

  private report(job: Job, messageId: string): void {
    const st = job.messages.get(messageId)!;
    const { claimId, caller } = job.request;
    if (!st.settled || !st.final || st.discarded || st.reported || !claimId || job.unreported) return;
    st.reported = true;
    const outcome = st.settled;
    const error = st.error;
    this.deps.settle(caller, claimId, { messageId, outcome, ...(error ? { error } : {}) }).then(undefined, (err: Error) => {
      // Undelivered: stop renewing, so the lease lapses and the server
      // settles what is left `stopped` — never a claim renewed forever with
      // nobody able to report on it.
      this.deps.reportFailure(`the speech report for message ${messageId}`, err);
      job.unreported = true;
    });
  }

  // ── leases ───────────────────────────────────────────────────────────────

  private ensureRenewing(): void {
    if (this.stopRenewing) return;
    this.stopRenewing = this.deps.every(SPEECH_RENEW_INTERVAL_MS, () => this.renewAll());
  }

  private renewAll(): void {
    const byCaller = new Map<string, { caller: SpeechCaller; jobs: Job[] }>();
    for (const job of this.jobs) {
      if (!job.request.claimId || job.unreported) continue;
      const key = callerKey(job.request.caller);
      const group = byCaller.get(key) ?? { caller: job.request.caller, jobs: [] };
      group.jobs.push(job);
      byCaller.set(key, group);
    }
    for (const { caller, jobs } of byCaller.values()) {
      this.deps.renew(caller, jobs.map((j) => j.request.claimId!)).then(
        ({ unknown }) => {
          for (const job of jobs) if (unknown.includes(job.request.claimId!)) this.forget(job);
        },
        (err: Error) => this.deps.reportFailure("the speech claim renewal", err),
      );
    }
  }

  /** The server holds no claim for this request any more: nobody waits on
   *  it, so it is dropped without reporting. */
  private forget(job: Job): void {
    job.unreported = true;
    if (this.head === job) this.cut();
    job.stopped = true;
    this.retire(job);
  }

  // ── state ────────────────────────────────────────────────────────────────

  private stateFor(caller: SpeechCaller | "any"): SpeechState {
    const mine = this.playing && (caller === "any" || callerKey(this.playing.job.request.caller) === callerKey(caller));
    const error = caller === "any" ? undefined : this.errors.get(callerKey(caller));
    const pending = this.jobs.some((j) => !j.stopped && (caller === "any" || callerKey(j.request.caller) === callerKey(caller)));
    return {
      speaking: !!mine,
      pending,
      ...(mine ? { runId: this.playing!.job.request.runId, messageId: this.playing!.messageId } : {}),
      ...(error ? { error: error.message, failedRunId: error.runId, failedMessageId: error.messageId, ...(error.voiceFailure ? { voiceFailure: true as const } : {}) } : {}),
    };
  }

  private emit(): void {
    for (const l of this.listeners) l.cb(this.stateFor(l.caller));
  }
}
