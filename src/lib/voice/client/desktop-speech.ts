"use client";

// The desktop's speech controller, with the browser's own engine call, player
// and server calls (spec 061 design §3.1). ONE per page: every caller — the
// Assistant, Build Studio, an app's broker — speaks through `desktopSpeech()`.

import { responseError } from "@/lib/http/response-error";
import { SpeechController, type SpeechCaller } from "./speech-controller";
import { getVoiceConfig, getVoiceEngines } from "./config-store";
import { AudioTimeline, type AudioContextLike } from "./audio-timeline";
import { createSpeechClient, type Clip } from "./speech-client";
import type { SpeechSettlement } from "../speech-settlement";

/** Who a request about a claim speaks for: an app's broker's identity, as the
 *  run routes read it (059 `callerFromRequest`). */
function callerHeaders(caller: SpeechCaller): Record<string, string> {
  return caller === "bos" ? {} : { "x-bos-app": caller.item };
}

async function post(url: string, caller: SpeechCaller, body: unknown): Promise<Response> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...callerHeaders(caller) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await responseError(res));
  return res;
}

/** What a caller of the desktop's speaker uses — all a test needs to replace. */
export type DesktopSpeech = Pick<SpeechController<unknown>, "speak" | "stopAll" | "stopCaller" | "onState">;

let controller: SpeechController<Clip> | null = null;
let override: DesktopSpeech | undefined;

/** Tests replace the desktop's speaker; `undefined` restores it. */
export function _setDesktopSpeechForTests(fake: DesktopSpeech | undefined): void {
  override = fake;
}

export function desktopSpeech(): DesktopSpeech {
  if (override) return override;
  if (controller) return controller;
  // The ONE player of the page (070 FR-009): one AudioContext, made on the
  // first segment and kept, every segment scheduled on its clock.
  const client = createSpeechClient({
    fetch: (input, init) => fetch(input, init),
    timeline: new AudioTimeline({ createContext: () => new AudioContext() as unknown as AudioContextLike }),
  });
  controller = new SpeechController<Clip>({
    ...client,
    renew: async (caller, claimIds) => (await post("/api/voice/claims/renew", caller, { claimIds })).json() as Promise<{ unknown: string[] }>,
    settle: async (caller, claimId, s: SpeechSettlement) => {
      await post("/api/voice/claims/settle", caller, { claimId, ...s });
    },
    // The vocabulary of the engine that will speak: a request's voice's
    // engine, else the active one (066 FR-004a).
    vocabulary: (engine) => {
      const id = engine ?? getVoiceConfig()?.ttsProvider;
      return getVoiceEngines().find((e) => e.id === id)?.cues ?? [];
    },
    speakMode: () => getVoiceConfig()?.speak ?? "all",
    every: (ms, fn) => {
      const t = setInterval(fn, ms);
      return () => clearInterval(t);
    },
    reportFailure: (what, err) => console.error(`[voice] ${what} failed:`, err),
    // The engine that was speaking (live-avatar, a GPU mid-synthesis) stops
    // too — a conversation's voice's engine, else the active one (066). A
    // refusal is reported; the speech here has already stopped either way.
    interrupt: (engine) => {
      void fetch("/api/voice/interrupt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(engine ? { engine } : {}) }).then(
        async (res) => {
          if (!res.ok) console.warn("[voice] the engine could not be interrupted:", await responseError(res));
        },
        (err: Error) => console.warn("[voice] the engine could not be interrupted:", err.message),
      );
    },
  });
  return controller;
}
