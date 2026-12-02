// THE recorder of a voice reference (067 ADR-9): mono PCM from the microphone,
// encoded as WAV — for Settings → Voice's clone dialog and for an app's
// recording (app-recording.ts). One recorder, so both record the same way.

import { encodeWAV } from "./wav";
import { openMicrophone } from "./microphone";

/** The rate a reference is recorded at: fixed, so the longest recording BOS
 *  makes for an app (60 s × 48 000 × 2 B ≈ 5.8 MB) always fits core's 10 MB
 *  reference limit — a native rate could be 96 kHz (067 ADR-9). */
export const REFERENCE_SAMPLE_RATE = 48_000;

/** A finished recording. `peak` is the loudest sample's magnitude (0–1): a
 *  muted or absent input records silence, which is no reference. */
export interface Recording {
  wav: Uint8Array;
  durationMs: number;
  peak: number;
}

export interface ReferenceRecorder {
  /** End the recording and encode what was recorded. Releases the mic. */
  stop(): Promise<Recording>;
  /** End it and discard what was recorded. Releases the mic. */
  cancel(): Promise<void>;
}

/** Open the microphone (the one way: `openMicrophone`, its failures named) and
 *  start recording. */
export async function startReferenceRecording(): Promise<ReferenceRecorder> {
  const stream = await openMicrophone({ audio: true });
  const ctx = new AudioContext({ sampleRate: REFERENCE_SAMPLE_RATE });
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but universally available, and this is a
  // short reference clip — an AudioWorklet module would be a second file to
  // serve for the same thing.
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(node);
  node.connect(ctx.destination);
  const startedAt = Date.now();
  const release = async () => {
    node.disconnect();
    source.disconnect();
    for (const t of stream.getTracks()) t.stop();
    await ctx.close();
  };
  return {
    async stop() {
      const durationMs = Date.now() - startedAt;
      const rate = ctx.sampleRate;
      await release();
      let peak = 0;
      for (const c of chunks) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]!));
      const blob = encodeWAV(chunks, rate);
      return { wav: new Uint8Array(await blob.arrayBuffer()), durationMs, peak };
    },
    cancel: release,
  };
}
