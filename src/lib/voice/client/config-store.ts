"use client";

// ONE client-side copy of the voice config, shared by every consumer: the mic
// button, the Assistant's output toggles, the Settings tab and the presence host.
//
// Each of those used to fetch `/api/voice` for itself and hold the result in its
// own state, refreshed only when that component happened to refresh it. Two such
// copies disagreeing is what let TTS run with the setting off (033 §9a), and a
// third copy would decide whether the avatar is on screen. One store, one fetch,
// one patch path — everyone re-renders together.

import { useSyncExternalStore } from "react";
import type { VoiceConfig } from "../types";
import type { CueSpec } from "@/lib/cues/cues";

export interface VoiceEngineInfo {
  id: string;
  displayName: string;
  /** The config namespace of the engine's settings — its item's settings
   *  panel. Absent for BOS's built-in engines and an item without a panel. */
  settingsNamespace?: string;
  /** Present when the engine has a visual presence BOS can host (036). */
  surface?: { url: string; label?: string };
  /** The speech cues the engine understands (054); absent when it has none. */
  cues?: CueSpec[];
}

interface VoiceSnapshot {
  config: VoiceConfig | null;
  engines: VoiceEngineInfo[];
  /** Why the last load failed (e.g. a damaged voice-config.json), or null. */
  error: string | null;
  /** Which secrets are stored (`openai.apiKey`): the config answers them blank. */
  secretsSet: Record<string, boolean>;
}

let snapshot: VoiceSnapshot = { config: null, engines: [], error: null, secretsSet: {} };
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): VoiceSnapshot {
  return snapshot;
}

function setSnapshot(next: Partial<VoiceSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  notify();
}

/** Fetch the config + engine list. Concurrent callers share one request. */
export function loadVoiceConfig(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = fetch("/api/voice")
    .then(async (r) => {
      const data = (await r.json()) as { config?: VoiceConfig; engines?: VoiceEngineInfo[]; secretsSet?: Record<string, boolean>; error?: string };
      if (!r.ok) throw new Error(data.error ?? `Voice settings could not be loaded (HTTP ${r.status})`);
      setSnapshot({
        config: data.config ?? snapshot.config,
        engines: data.engines ?? snapshot.engines,
        secretsSet: data.secretsSet ?? snapshot.secretsSet,
        error: null,
      });
    })
    // Consumers keep the previous config, but the failure is recorded so
    // Settings → Voice can say why instead of showing "Loading…" forever.
    .catch((err: unknown) => { setSnapshot({ error: (err as Error).message }); })
    .finally(() => { inFlight = null; });
  return inFlight;
}

/** Persist a patch and adopt the server's merged result as the new truth. */
export async function patchVoiceConfig(patch: Partial<VoiceConfig>): Promise<VoiceConfig | null> {
  const res = await fetch("/api/voice", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ patch }),
  }).then((r) => r.json() as Promise<{ config?: VoiceConfig; secretsSet?: Record<string, boolean>; error?: string }>);
  if (res.error) throw new Error(res.error);
  if (res.config) setSnapshot({ config: res.config, ...(res.secretsSet ? { secretsSet: res.secretsSet } : {}) });
  return res.config ?? null;
}

export function getVoiceConfig(): VoiceConfig | null {
  return snapshot.config;
}

/** Why the last load failed, or null. */
export function getVoiceConfigError(): string | null {
  return snapshot.error;
}

export function getVoiceEngines(): VoiceEngineInfo[] {
  return snapshot.engines;
}

/** Forget the page's copy — for the test harness only. The copy is
 *  module-global, so a test that loaded or patched it decided what the next
 *  test in the same worker saw (tests/apps/voice-broker.test.ts failed or
 *  passed on test order). Listeners stay: they belong to their subscribers. */
export function _resetVoiceConfigForTests(): void {
  snapshot = { config: null, engines: [], error: null, secretsSet: {} };
  inFlight = null;
}

/** Outside React: be told when the shared voice config changes. */
export function subscribeVoiceConfig(listener: () => void): () => void {
  return subscribe(listener);
}

function useVoiceSnapshot(): VoiceSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // After a failed load, wait for an explicit retry (opening Settings → Voice
  // calls loadVoiceConfig) rather than refetching on every render.
  if (!snap.config && !snap.error && !inFlight) void loadVoiceConfig();
  return snap;
}

export function useVoiceConfig(): VoiceConfig | null {
  return useVoiceSnapshot().config;
}

/** Which voice secrets are stored — their values are answered blank. */
export function useVoiceSecretsSet(): Record<string, boolean> {
  return useVoiceSnapshot().secretsSet;
}

export function useVoiceEngines(): VoiceEngineInfo[] {
  return useVoiceSnapshot().engines;
}

/** Why the voice settings could not be loaded, or null. */
export function useVoiceConfigError(): string | null {
  return useVoiceSnapshot().error;
}

/** The engine that can render the agent visually, if any (036 FR-009). Chosen
 *  independently of `ttsProvider` — the avatar renders audio from whichever
 *  engine synthesized it, as an audio sink. */
export function usePresenceEngine(): VoiceEngineInfo | null {
  return useVoiceSnapshot().engines.find((e) => e.surface?.url) ?? null;
}
