// The browser's client for BOS's one speech recognition, POST /api/voice/stt
// (066 FR-019; design §12.2 ADR-11) — the ONE place the route is spelled.
// Dictation and Settings → Voice call it as BOS; the app voice broker calls
// it with the app's `x-bos-app`. Framework-free.

import { responseError } from "@/lib/http/response-error";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

/** A recording's bytes, or a recording in Files (BOS reads it). */
export type ClipRequest = { bytes: Blob } | { path: string };

/** The recording's text. A refusal is an Error with the server's message and
 *  its `name` — `SttNotConfiguredError` when there is no STT URL, which a
 *  dialog shows as nothing. */
export async function transcribeRequest(clip: ClipRequest, headers: Record<string, string> = {}): Promise<{ transcript: string }> {
  const form = new FormData();
  if ("bytes" in clip) form.append("audio", clip.bytes, clip.bytes.type.includes("wav") ? "audio.wav" : "audio.webm");
  else form.append("path", clip.path);
  const res = await fetch("/api/voice/stt", { method: "POST", body: form, headers });
  if (!res.ok) {
    const copy = res.clone();
    const err = new Error(await responseError(res));
    const name = (parseJsonOrUndefined(await copy.text()) as { name?: unknown } | undefined)?.name;
    if (typeof name === "string") err.name = name;
    throw err;
  }
  const body = (await res.json()) as { transcript?: unknown };
  return { transcript: typeof body.transcript === "string" ? body.transcript : "" };
}

/** Is this the server saying "speech recognition is not configured"? */
export const isSttNotConfigured = (err: unknown): boolean => err instanceof Error && err.name === "SttNotConfiguredError";
