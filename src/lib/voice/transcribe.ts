import "server-only";
import path from "path";
import * as vfs from "@/os/vfs";
import { loadVoiceConfig } from "./config";
import { transcribeAudio } from "./stt-client";
import type { VoiceConfig } from "./types";
import { MAX_REFERENCE_BYTES, REFERENCE_TYPES } from "./voices";

// BOS's ONE way to transcribe a recording (066 FR-017, FR-019; design §12.2
// ADR-11): dictation, Settings → Voice's clone dialog and apps
// (`__bos.voice.transcribe`) all come here through POST /api/voice/stt.

export type Clip = { bytes: Buffer; mimeType: string } | { path: string };

/** Speech recognition is configured when the STT URL, trimmed, is not empty
 *  (FR-017) — the one test. The URL has a default, so a BOS that never saved
 *  one asks that server, and a server that does not answer is a failure. */
export function sttConfigured(cfg: Pick<VoiceConfig, "sttUrl">): boolean {
  return cfg.sttUrl.trim() !== "";
}

/** Settings → Voice has no STT URL — told apart so an app shows nothing. */
export class SttNotConfiguredError extends Error {
  readonly status = 503;
  constructor() {
    super("speech recognition is not configured — set the STT URL in Settings → Voice");
    this.name = "SttNotConfiguredError";
  }
}

/** A recording that cannot be transcribed as asked: the caller's mistake. */
export class TranscribeRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 413) {
    super(message);
    this.name = "TranscribeRefusedError";
  }
}

/** The recording's text. Refuses before reading a file or asking a server
 *  when speech recognition is not configured. A path is a recording in Files,
 *  of a reference recording's type and size — read in the caller's feature
 *  scope (the route's). */
export async function transcribeClip(clip: Clip): Promise<{ transcript: string }> {
  const cfg = await loadVoiceConfig();
  if (!sttConfigured(cfg)) throw new SttNotConfiguredError();
  if ("bytes" in clip) return transcribeAudio(clip.bytes, clip.mimeType, cfg);
  const { buffer, mimeType } = await readRecording(clip.path);
  return transcribeAudio(buffer, mimeType, cfg);
}

async function readRecording(vfsPath: string): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!vfsPath.startsWith("/")) throw new TranscribeRefusedError("path must be an absolute path in Files (the VFS)", 400);
  const ext = path.posix.extname(vfsPath).toLowerCase();
  const mimeType = REFERENCE_TYPES[ext];
  if (!mimeType) {
    throw new TranscribeRefusedError(`"${ext || vfsPath}" is not a recording's type — it must be ${Object.keys(REFERENCE_TYPES).join(", ")}`, 400);
  }
  let buffer: Buffer;
  try {
    buffer = await vfs.readBuffer(vfsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new TranscribeRefusedError(`there is no file ${vfsPath}`, 404);
    throw err;
  }
  if (buffer.length > MAX_REFERENCE_BYTES) throw new TranscribeRefusedError("a recording to transcribe may be at most 10 MB", 413);
  return { buffer, mimeType };
}
