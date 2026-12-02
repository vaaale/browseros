import "server-only";
import type { VoiceConfig } from "./types";

/** The speech-recognition server refused, or did not answer (066 FR-019) —
 *  its own words, or where it was looked for and why it was not reached. */
export class SttServerError extends Error {
  readonly status = 502;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SttServerError";
  }
}

/** One exchange with the configured OpenAI-compatible STT server
 *  (`POST <sttUrl>/v1/audio/transcriptions`). Callers go through
 *  `transcribeClip` (transcribe.ts), which decides whether there is a server. */
export async function transcribeAudio(
  audioBuffer: Buffer,
  mimeType: string,
  cfg: VoiceConfig,
): Promise<{ transcript: string }> {
  const form = new FormData();
  const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("mp4") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm";
  // Wrap in a Uint8Array view: a Node Buffer isn't assignable to DOM BlobPart.
  const blob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
  form.append("file", blob, `audio.${ext}`);
  form.append("model", cfg.sttModel);
  form.append("language", cfg.language);
  form.append("response_format", "json");

  const base = cfg.sttUrl.trim().replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form });
  } catch (err) {
    const why = (err as Error & { cause?: { code?: string; message?: string } }).cause?.code ?? (err as Error).message;
    throw new SttServerError(`cannot reach the speech recognition server at ${base} (${why}) — check the STT URL in Settings → Voice`, { cause: err });
  }

  if (!res.ok) {
    throw new SttServerError(`the speech recognition server at ${base} refused (HTTP ${res.status}): ${await bodyText(res)}`);
  }

  let data: { text?: string; transcript?: string };
  try {
    data = (await res.json()) as { text?: string; transcript?: string };
  } catch (err) {
    throw new SttServerError(`the speech recognition server at ${base} answered something that is not JSON (${(err as Error).message})`, { cause: err });
  }
  const transcript = data.text ?? data.transcript ?? "";
  return { transcript };
}

/** A refusal's body as text — or, when it cannot be read, that it could not
 *  and why, never the bare status text in its place. */
async function bodyText(res: Response): Promise<string> {
  try {
    return (await res.text()).trim() || res.statusText || "(no body)";
  } catch (err) {
    return `(its body could not be read: ${(err as Error).message})`;
  }
}
