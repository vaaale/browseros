"use client";

import { useSyncExternalStore } from "react";

// 049-chat-steering FR-012/FR-013 — "which conversations are busy right now?",
// live, for every surface that wants to say so.
//
// The run engine already supports N detached per-conversation runs; what it
// never exposed is their status to anything other than the one viewer attached
// to a given run's event stream. That is precisely the wrong shape for both
// things this module feeds:
//
//   - the conversation list's running dot covers conversations NOT on screen,
//     whose event streams this page never attached to;
//   - the background-finish toast exists exactly for the run whose viewer went
//     away, so "listen for run_finished on the stream you are attached to"
//     answers the opposite question.
//
// So the source of truth is the server's own active-run scan
// (`GET /api/assistant/runs?all=1`), polled and DIFFED: a conversation that was
// in the set and is no longer has finished, whether or not anyone watched it
// (ADR-5). Attached viewers additionally push what they already know
// (`noteRunStarted`/`noteRunFinished`) so the conversation you are driving
// yourself flips instantly instead of up to one poll late — the poll stays the
// authority, the notes are just a head start.

const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 5000;

export interface ActiveRunInfo {
  runId: string;
  conversationId: string;
  agentId?: string;
  startedAt?: number;
}

/** A background run that completed while its conversation was not being viewed. */
export interface BackgroundFinish {
  /** Stable key for the toast list (one per finished run). */
  id: string;
  conversationId: string;
  agentId?: string;
  at: number;
}

interface State {
  /** conversationId → the run currently executing for it. */
  active: Map<string, ActiveRunInfo>;
  finishes: BackgroundFinish[];
}

const state: State = { active: new Map(), finishes: [] };

const listeners = new Set<() => void>();
/** Conversations with a mounted chat view — a finish there is not "background". */
const viewing = new Map<string, number>();

let pollTimer: ReturnType<typeof setTimeout> | undefined;
/** Snapshot identity for useSyncExternalStore: bumped on every real change. */
let activeSnapshot: ReadonlySet<string> = new Set();
let finishSnapshot: readonly BackgroundFinish[] = [];

function notify(): void {
  for (const l of listeners) l();
}

function recomputeActiveSnapshot(): void {
  activeSnapshot = new Set(state.active.keys());
}

function sameKeys(a: ReadonlySet<string>, b: Map<string, ActiveRunInfo>): boolean {
  if (a.size !== b.size) return false;
  for (const k of b.keys()) if (!a.has(k)) return false;
  return true;
}

/** Is this conversation on screen in some mounted chat right now? */
export function isViewing(conversationId: string): boolean {
  return (viewing.get(conversationId) ?? 0) > 0;
}

/**
 * Declare that a mounted chat view is showing this conversation, so a run
 * finishing in it is NOT reported as a background finish (the user can already
 * see it complete — the spec's suppression edge case). Returns the undo.
 *
 * Counted rather than boolean: two embedders (the Assistant app and Build
 * Studio) can legitimately show the same conversation, and the first to unmount
 * must not cancel the other's claim.
 */
export function markViewing(conversationId: string): () => void {
  if (!conversationId) return () => undefined;
  viewing.set(conversationId, (viewing.get(conversationId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (viewing.get(conversationId) ?? 1) - 1;
    if (n > 0) viewing.set(conversationId, n);
    else viewing.delete(conversationId);
  };
}

function recordFinish(info: ActiveRunInfo): void {
  // Suppressed for the conversation the user is looking at (FR-013).
  if (isViewing(info.conversationId)) return;
  state.finishes = [
    ...state.finishes,
    { id: info.runId, conversationId: info.conversationId, agentId: info.agentId, at: Date.now() },
  ];
  finishSnapshot = state.finishes;
}

/** Replace the active set from a server scan and raise a finish for anything
 *  that dropped out of it. The ONE place a background finish is detected. */
function applyScan(rows: ActiveRunInfo[]): void {
  const next = new Map<string, ActiveRunInfo>();
  for (const r of rows) {
    if (r?.conversationId && r.runId) next.set(r.conversationId, r);
  }
  // Whether the SET of running conversations changed — i.e. whether the dots
  // need repainting. A run merely continuing is not a change, and recomputing
  // the snapshot anyway would hand useSyncExternalStore a fresh Set identity
  // every two seconds with no notification to match it, which is precisely what
  // its "cache the snapshot" rule exists to prevent.
  const keysChanged = !sameKeys(activeSnapshot, next);
  let changed = keysChanged;
  for (const [conversationId, info] of state.active) {
    const still = next.get(conversationId);
    // A DIFFERENT run id means the first one finished and another started
    // between two polls — still a completion, and still worth announcing.
    if (!still || still.runId !== info.runId) {
      recordFinish(info);
      changed = true;
    }
  }
  state.active = next;
  if (keysChanged) recomputeActiveSnapshot();
  if (changed) notify();
}

/** An attached viewer saw its own run start — show the dot now, not next poll. */
export function noteRunStarted(conversationId: string, runId: string, agentId?: string): void {
  const existing = state.active.get(conversationId);
  if (existing?.runId === runId) return;
  state.active.set(conversationId, { runId, conversationId, agentId });
  recomputeActiveSnapshot();
  notify();
}

/**
 * An attached viewer saw `run_finished`. Clears the dot immediately (FR-012) and
 * raises the finish through the SAME path the poll uses.
 *
 * It must raise it: `attachToRun` keeps tailing a run after the user switches
 * conversations (that is what makes a background run background), so this fires
 * for runs nobody is looking at — and because it removes the run from the active
 * set, the poll's diff can no longer see it leave. Leaving the notification to
 * the poll therefore suppressed it for precisely the conversations FR-013 is
 * about. `recordFinish` still applies the viewing check, which is the real
 * foreground test; being attached is not.
 *
 * Exactly-once survives either order: whichever of this and the poll gets there
 * first removes the entry, and the other then finds nothing to report.
 */
export function noteRunFinished(conversationId: string, runId: string): void {
  const existing = state.active.get(conversationId);
  if (!existing || existing.runId !== runId) return;
  state.active.delete(conversationId);
  recordFinish(existing);
  recomputeActiveSnapshot();
  notify();
}

export function dismissFinish(id: string): void {
  if (!state.finishes.some((f) => f.id === id)) return;
  state.finishes = state.finishes.filter((f) => f.id !== id);
  finishSnapshot = state.finishes;
  notify();
}

/** A poll failure is REPORTED and then tolerated: the next tick retries, and
 *  leaving the last known set in place is strictly better than claiming every
 *  run just finished (which is what clearing it would do — a false "background
 *  run finished" toast for every live run, on one dropped packet). What it must
 *  never do is fail silently. */
function reportPollFailure(err: unknown): void {
  console.warn("active-run poll failed; keeping the last known set", err);
}

async function pollOnce(): Promise<void> {
  let rows: ActiveRunInfo[];
  try {
    const res = await fetch("/api/assistant/runs?all=1");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { activeRuns?: ActiveRunInfo[] };
    if (!Array.isArray(data?.activeRuns)) throw new Error("malformed response: no activeRuns array");
    rows = data.activeRuns;
  } catch (err) {
    reportPollFailure(err);
    return;
  }
  applyScan(rows);
}

function schedule(): void {
  if (listeners.size === 0) return;
  const delay = state.active.size > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  pollTimer = setTimeout(() => {
    void tick();
  }, delay);
  pollTimer.unref?.();
}

async function tick(): Promise<void> {
  pollTimer = undefined;
  // A hidden tab has nothing to show and nobody to show it to; the focus
  // listener below catches it up the moment it comes back.
  if (typeof document === "undefined" || !document.hidden) await pollOnce();
  schedule();
}

function startPolling(): void {
  if (pollTimer || listeners.size === 0) return;
  void tick();
}

function stopPolling(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = undefined;
}

let focusHooked = false;
function hookFocus(): void {
  if (focusHooked || typeof window === "undefined") return;
  focusHooked = true;
  const refresh = () => {
    if (listeners.size > 0 && !document.hidden) void pollOnce();
  };
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
}

export function subscribeActiveRuns(cb: () => void): () => void {
  listeners.add(cb);
  hookFocus();
  startPolling();
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) stopPolling();
  };
}

export function getActiveRunConversations(): ReadonlySet<string> {
  return activeSnapshot;
}

export function getBackgroundFinishes(): readonly BackgroundFinish[] {
  return finishSnapshot;
}

/** The conversations with a run executing right now. Subscribing is what keeps
 *  the poll alive, so a page with no interested component polls nothing. */
export function useActiveRunConversations(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeActiveRuns, getActiveRunConversations, getActiveRunConversations);
}

/** Undismissed background-run completions, newest last. */
export function useBackgroundFinishes(): readonly BackgroundFinish[] {
  return useSyncExternalStore(subscribeActiveRuns, getBackgroundFinishes, getBackgroundFinishes);
}

/** Test seam: drop all state between cases (module singleton, as designed). */
export function _resetActiveRunsForTests(): void {
  stopPolling();
  state.active = new Map();
  state.finishes = [];
  viewing.clear();
  recomputeActiveSnapshot();
  finishSnapshot = state.finishes;
}

/** Test seam: feed a scan result without going over HTTP. */
export function _applyScanForTests(rows: ActiveRunInfo[]): void {
  applyScan(rows);
}
