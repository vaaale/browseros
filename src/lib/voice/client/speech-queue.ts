// The speech pipeline behind useVoice (spec 054 §5.2). Framework-free, with the
// engine call and the audio player injected, so the ordering rules are tested
// without a browser.
//
// Segment n + 1 is synthesized while segment n plays, so a reply is heard as
// continuous speech instead of sentence – silence – sentence. Exactly one
// synthesis runs at a time and at most one runs ahead of playback: the
// reference server serves one request at a time, and synthesizing further ahead
// would only waste work a barge-in throws away.

import type { SpeechSegment } from "../segments";

/** How a segment's playback is going (070 design D-9). A player that calls
 *  neither is handed one segment at a time, as before 070. */
export interface PlayProgress {
  /** All of this segment's audio is on the timeline: the next segment may be
   *  handed over now, to start at its end exactly (FR-010). */
  scheduled(): void;
  /** Its first sample is sounding (061: who is speaking). */
  started(): void;
}

export interface SpeechQueueDeps<Clip, Voice = undefined> {
  /** Synthesize one segment, in the voice it was queued with (066). Resolves
   *  when the clip can START playing — for a stream, once its format is known
   *  (070). Rejects with the engine's own message. */
  synthesize(segment: SpeechSegment, signal: AbortSignal, voice: Voice): Promise<Clip>;
  /** Play a clip to its end: resolves when its last sample has played. */
  play(clip: Clip, signal: AbortSignal, progress: PlayProgress): Promise<void>;
  /** The clip's synthesis is complete — a stream has ended (070 FR-011);
   *  rejects when it broke. Absent: when `synthesize` resolved. */
  complete?(clip: Clip): Promise<void>;
  /** A segment could not be synthesized or played. The rest of its reply is
   *  dropped — speech never skips ahead past a gap the user cannot see. */
  onError(err: Error, segment: SpeechSegment, messageId: string): void;
  /** Everything queued has been spoken. Not called after `stop()`. */
  onIdle(): void;
  /** A segment of `messageId` starts playing (061: who is speaking). */
  onPlaying?(messageId: string): void;
  /** A segment of `messageId` has played to its end (061: a message settles
   *  `spoken` when its last one has). */
  onPlayed?(messageId: string): void;
}

type Outcome<Clip> = { ok: true; clip: Clip } | { ok: false; error: Error };

interface Item<Clip, Voice> {
  messageId: string;
  segment: SpeechSegment;
  /** Rides with its segment: two requests in turn, in two voices, are each
   *  synthesized in their own (066 ADR-5). */
  voice: Voice;
  /** Settled, never rejects — so a failed prefetch is not an unhandled
   *  rejection while it waits its turn. */
  outcome?: Promise<Outcome<Clip>>;
  ready: boolean;
  /** Handed to the player. */
  started: boolean;
  /** Its synthesis broke after it became playable (`complete` rejected). */
  broken?: Error;
}

const asError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));

export class SpeechQueue<Clip, Voice = undefined> {
  private items: Item<Clip, Voice>[] = [];
  private generation = new AbortController();
  private synthesizing = false;
  private loopFor: AbortSignal | null = null;
  /** The loop's wait for something to change (a synthesis done, a segment
   *  played, a segment queued). */
  private wake: (() => void) | null = null;

  constructor(private readonly deps: SpeechQueueDeps<Clip, Voice>) {}

  enqueue(messageId: string, segment: SpeechSegment, ...[voice]: Voice extends undefined ? [voice?: Voice] : [voice: Voice]): void {
    this.items.push({ messageId, segment, voice: voice as Voice, ready: false, started: false });
    this.startSynthesis();
    this.poke();
    if (this.loopFor !== this.generation.signal) void this.run(this.generation.signal);
  }

  /** Something is queued, synthesizing or playing. */
  get busy(): boolean {
    return this.items.length > 0;
  }

  /** Barge-in: stop playback and any synthesis, and forget everything queued. */
  stop(): void {
    this.generation.abort();
    this.generation = new AbortController();
    this.items = [];
    this.synthesizing = false;
    this.poke();
  }

  private poke(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private changed(): Promise<void> {
    return new Promise<void>((resolve) => (this.wake = resolve));
  }

  /** Start the one synthesis allowed now, if any: the head, or — once the head
   *  is ready to play — the segment after it. At most one runs ahead of
   *  playback; the head leaves the queue only when it has PLAYED. */
  private startSynthesis(): void {
    if (this.synthesizing) return;
    const head = this.items[0];
    const target = head && !head.outcome ? head : head?.ready && this.items[1] && !this.items[1].outcome ? this.items[1] : undefined;
    if (!target) return;
    const signal = this.generation.signal;
    this.synthesizing = true;
    target.outcome = this.deps.synthesize(target.segment, signal, target.voice).then(
      (clip): Outcome<Clip> => {
        target.ready = true;
        return { ok: true, clip };
      },
      (error: unknown): Outcome<Clip> => ({ ok: false, error: asError(error) }),
    );
    void target.outcome.then(async (outcome) => {
      // One synthesis at a time means until it is COMPLETE: a stream's next
      // request starts once it has ended, never on its first chunk (G-4).
      if (outcome.ok && this.deps.complete) {
        try {
          await this.deps.complete(outcome.clip);
        } catch (broken) {
          // It broke: nothing more of its message is synthesized. What arrived
          // still plays, and the player reports `broken` after it (Q-3) — the
          // player reads the same stream, so the failure reaches onError once.
          if (signal === this.generation.signal) {
            target.broken = asError(broken);
            this.dropRestOf(target);
          }
        }
      }
      if (signal !== this.generation.signal) return;
      this.synthesizing = false;
      if (this.deps.complete) {
        this.startSynthesis();
        this.poke();
      }
    });
  }

  /** Drop the segments of `item`'s message that come after it and were not
   *  handed to the player. */
  private dropRestOf(item: Item<Clip, Voice>): void {
    const at = this.items.indexOf(item);
    this.items = this.items.filter((it, i) => i <= at || it.started || it.messageId !== item.messageId);
  }

  private async run(signal: AbortSignal): Promise<void> {
    this.loopFor = signal;
    const playing = new Set<Promise<void>>();
    while (!signal.aborted) {
      const next = this.items.find((it) => !it.started);
      if (!next) {
        if (!playing.size) break;
        await Promise.race([...playing, this.changed()]);
        continue;
      }
      if (!next.outcome) this.startSynthesis();
      if (!next.outcome) {
        // Not its turn to be synthesized yet: wait for what is ahead of it.
        await Promise.race([...playing, this.changed()]);
        continue;
      }
      const outcome = await next.outcome;
      if (signal.aborted) return;
      if (!this.items.includes(next)) continue; // its message failed meanwhile
      if (!outcome.ok) {
        // A failure waits its turn, behind what is still playing.
        await Promise.all(playing);
        if (signal.aborted) return;
        if (this.items.includes(next)) this.fail(next, outcome.error);
        continue;
      }
      next.started = true;
      let scheduled!: () => void;
      const onTimeline = new Promise<void>((resolve) => (scheduled = resolve));
      let announced = false;
      const announce = () => {
        if (announced || signal.aborted || !this.items.includes(next)) return;
        announced = true;
        this.deps.onPlaying?.(next.messageId);
      };
      // Nothing else sounding: it starts now. Behind another segment, it says
      // so when it starts (070: `started`).
      if (!playing.size) announce();
      const tracked: Promise<void> = this.deps
        .play(outcome.clip, signal, { scheduled, started: announce })
        .then(
          () => {
            if (signal.aborted || !this.items.includes(next)) return;
            // Played to its end — but a stream that broke was not all of the
            // segment: its message fails, never settles spoken short.
            if (next.broken) return this.fail(next, next.broken);
            announce();
            this.items = this.items.filter((it) => it !== next);
            this.deps.onPlayed?.(next.messageId);
          },
          (err: unknown) => {
            if (signal.aborted || !this.items.includes(next)) return;
            this.fail(next, asError(err));
          },
        )
        .finally(() => {
          playing.delete(tracked);
          if (signal.aborted) return;
          // A segment ready to be handed over is played first, and the loop
          // starts the prefetch after it; otherwise the next synthesis may
          // start now that the queue's head has moved on.
          if (!this.items.find((it) => !it.started)?.ready) this.startSynthesis();
          this.poke();
        });
      playing.add(tracked);
      // Start playing first, then the prefetch: the player is busy for the
      // whole clip, which is exactly the time the next synthesis gets.
      this.startSynthesis();
      // The next segment goes to the player once this one is all on the
      // timeline — or, with a player that does not say, once it has played.
      await Promise.race([onTimeline, tracked]);
    }
    if (signal.aborted) return;
    this.loopFor = null;
    this.deps.onIdle();
  }

  private fail(item: Item<Clip, Voice>, error: Error): void {
    this.items = this.items.filter((it) => it.messageId !== item.messageId);
    this.deps.onError(error, item.segment, item.messageId);
  }
}
