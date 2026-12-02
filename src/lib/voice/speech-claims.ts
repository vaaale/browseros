import "server-only";
import { randomUUID } from "crypto";
import { assertCallerOwns } from "@/lib/assistant/conversation-access";
import type { HookContext } from "@/lib/assistant/hooks";
import { bindHooks } from "@/lib/assistant/hooks";
import { selectRunHooks } from "@/lib/assistant/run-hooks";
import { runManager, type Run } from "@/lib/assistant/run-manager";
import { logger } from "@/lib/logging";
import type { SpeechOutcome, SpeechSettlement } from "./speech-settlement";

export type { SpeechOutcome, SpeechSettlement } from "./speech-settlement";

// Speech settlement, decided on the server (spec 061 FR-007 – FR-011; design
// §2.1).
//
// Every assistant message of a chat run settles exactly once:
//   - `spoken` / `stopped` / `failed` — reported by the desktop that CLAIMED
//     the run (it started it with `speak: true`);
//   - `not-spoken` — the run ended and nobody had claimed it;
//   - `stopped` — the claim's lease lapsed: the desktop stopped renewing it
//     (the tab closed, the browser died), so it will never report.
// No outcome depends on a browser remembering to send it: each has a
// server-side end — the run's end, or the lease's timer. That is the presence
// lease's rule ("liveness is something the renderer proves",
// docs/dev/design-heuristics.md), applied to speech.
//
// In-process on purpose (design D-4): a claim lives in the process running its
// run, the only one that sees the run end, and every request about it goes to
// the origin that started it.

/** How long a claim lives without a renewal — the presence lease's figure
 *  (src/lib/voice/presence.ts); the desktop renews every 4 s. */
export const SPEECH_CLAIM_TTL_MS = 12_000;

const LAPSED = "speech ended: the desktop went away";

/** How long a finished claim is remembered, so a late or racing report is
 *  answered with what was decided rather than "no such claim" — the run
 *  manager's own retention (RETENTION_MS). */
export const SPEECH_CLAIM_RETENTION_MS = 5 * 60_000;

/** A request about a claim that cannot be answered — unknown, or a bad body. */
export class SpeechClaimError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "SpeechClaimError";
  }
}

export interface SpeechClock {
  now(): number;
  /** Returns a cancel. */
  setTimeout(fn: () => void, ms: number): () => void;
}

const realClock: SpeechClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
};

interface Claim {
  claimId: string;
  expiresAt: number;
  cancelTimer: () => void;
  lapsed: boolean;
}

interface Tracked {
  ctx: HookContext;
  claim: Claim | null;
  /** Every assistant message of the run seen so far, and its outcome once settled. */
  messages: Map<string, SpeechOutcome | null>;
  ended: boolean;
  /** Every message settled and the run over: kept only to answer late reports. */
  done: boolean;
  unsubscribe: () => void;
}

interface Registry {
  byRun: Map<string, Tracked>;
  byClaim: Map<string, string>;
  clock: SpeechClock;
}

// On globalThis: the routes and the run starter are compiled into separate
// module graphs, and both must see the same claims.
function registry(): Registry {
  const g = globalThis as { __bosSpeechClaims?: Registry };
  return (g.__bosSpeechClaims ??= { byRun: new Map(), byClaim: new Map(), clock: realClock });
}

/** Tests drive the lease with their own clock; `undefined` restores the real one. */
export function _setSpeechClockForTests(clock: SpeechClock | undefined): void {
  registry().clock = clock ?? realClock;
}

/** Follow a chat run's speech from its start: every assistant message it
 *  produces settles exactly once (FR-007). With `claim`, a desktop has
 *  undertaken to speak it, and the answer is that claim's id. */
export function trackRunSpeech(run: Run, ctx: HookContext, opts: { claim: boolean }): string | null {
  const reg = registry();
  const tracked: Tracked = { ctx, claim: null, messages: new Map(), ended: false, done: false, unsubscribe: () => undefined };
  if (opts.claim) {
    tracked.claim = { claimId: randomUUID(), expiresAt: 0, cancelTimer: () => undefined, lapsed: false };
    reg.byClaim.set(tracked.claim.claimId, run.id);
    arm(run.id, tracked);
  }
  reg.byRun.set(run.id, tracked);
  tracked.unsubscribe = runManager().subscribe(run, 0, (e) => {
    if (e.type === "message" && e.message.role === "assistant") {
      if (!tracked.messages.has(e.message.id)) tracked.messages.set(e.message.id, null);
      // A claim that has lapsed will never report this message either.
      if (tracked.claim?.lapsed) settleAll(run.id, tracked, "stopped", LAPSED);
    } else if (e.type === "run_finished") {
      tracked.ended = true;
      if (!tracked.claim) settleAll(run.id, tracked, "not-spoken");
      else if (tracked.claim.lapsed) settleAll(run.id, tracked, "stopped", LAPSED);
      forgetIfDone(run.id, tracked);
    }
  });
  return tracked.claim?.claimId ?? null;
}

/** Extend each claim's lease. A claim the server does not hold — never, or no
 *  longer (lapsed, or a restart) — is named in `unknown`, so the desktop stops
 *  speaking for a claim nobody is waiting on. */
export function renewClaims(claimIds: string[], caller: HookContext["owner"]): { renewed: string[]; unknown: string[] } {
  const reg = registry();
  const found: { runId: string; tracked: Tracked }[] = [];
  const unknown: string[] = [];
  for (const claimId of claimIds) {
    const runId = reg.byClaim.get(claimId);
    const tracked = runId ? reg.byRun.get(runId) : undefined;
    if (!runId || !tracked?.claim || tracked.claim.lapsed || tracked.done) unknown.push(claimId);
    else found.push({ runId, tracked });
  }
  // All or nothing: a request naming a claim that is not the caller's is
  // refused whole (ConversationNotYoursError → 403), renewing none of them.
  for (const { tracked } of found) assertCallerOwns(tracked.ctx.conversationId, caller);
  for (const { runId, tracked } of found) arm(runId, tracked);
  return { renewed: found.map((f) => f.tracked.claim!.claimId), unknown };
}

/** The desktop's report for one message of a claimed run. */
export async function settleSpeech(claimId: string, s: SpeechSettlement, caller: HookContext["owner"]): Promise<{ ok: true } | { already: SpeechOutcome }> {
  const reg = registry();
  const runId = reg.byClaim.get(claimId);
  const tracked = runId ? reg.byRun.get(runId) : undefined;
  if (!runId || !tracked) throw new SpeechClaimError(`no speech claim ${claimId}: it has ended, or was never made here`, 404);
  assertCallerOwns(tracked.ctx.conversationId, caller);
  if (!tracked.messages.has(s.messageId)) throw new SpeechClaimError(`message ${s.messageId} is not an assistant message of run ${runId}`, 400);
  const already = tracked.messages.get(s.messageId);
  if (already) return { already };
  await settleOne(tracked, s);
  forgetIfDone(runId, tracked);
  return { ok: true };
}

function arm(runId: string, tracked: Tracked): void {
  const claim = tracked.claim!;
  const { clock } = registry();
  claim.cancelTimer();
  claim.expiresAt = clock.now() + SPEECH_CLAIM_TTL_MS;
  claim.cancelTimer = clock.setTimeout(() => {
    claim.lapsed = true;
    settleAll(runId, tracked, "stopped", LAPSED);
    forgetIfDone(runId, tracked);
  }, SPEECH_CLAIM_TTL_MS);
}

/** Settle every message not yet settled. Delivery is not awaited here — the
 *  callers are a run-event listener and a timer — and a failure to deliver is
 *  logged with its cause by `settleOne`. */
function settleAll(runId: string, tracked: Tracked, outcome: SpeechOutcome, error?: string): void {
  for (const [messageId, settled] of tracked.messages) {
    if (settled) continue;
    void settleOne(tracked, { messageId, outcome, ...(error ? { error } : {}) });
  }
  forgetIfDone(runId, tracked);
}

async function settleOne(tracked: Tracked, s: SpeechSettlement): Promise<void> {
  tracked.messages.set(s.messageId, s.outcome);
  try {
    await dispatchSpeechSettled(tracked.ctx, s);
  } catch (err) {
    // Observers' own failures are contained and reported by the hook
    // composition; what reaches here is the SELECTION failing (e.g. two
    // providers in one scope, which refuses every new run too). The
    // settlement is recorded; its delivery failed, and that is logged.
    logger().error("voice.speech", `speech settlement of ${s.messageId} could not be delivered`, err, { conversation: tracked.ctx.conversationId });
  }
}

/** Deliver one settlement to the `onSpeechSettled` observers whose scope
 *  applies to the spoken run — chosen again now, since the run may be over. */
export async function dispatchSpeechSettled(ctx: HookContext, s: SpeechSettlement): Promise<void> {
  // The spoken run is over: nothing can stop it, so its signal never aborts
  // (067 ADR-2) — onSpeechSettled's own limit still does.
  const scoped = await selectRunHooks({
    runId: ctx.runId,
    conversationId: ctx.conversationId,
    agentId: ctx.agentId,
    runKind: ctx.runKind,
    signal: new AbortController().signal,
  });
  await bindHooks(scoped).onSpeechSettled(s);
}

function forgetIfDone(runId: string, tracked: Tracked): void {
  if (tracked.done || !tracked.ended || [...tracked.messages.values()].some((v) => v === null)) return;
  const reg = registry();
  tracked.done = true;
  tracked.unsubscribe();
  tracked.claim?.cancelTimer();
  reg.clock.setTimeout(() => {
    if (tracked.claim) reg.byClaim.delete(tracked.claim.claimId);
    if (reg.byRun.get(runId) === tracked) reg.byRun.delete(runId);
  }, SPEECH_CLAIM_RETENTION_MS);
}
