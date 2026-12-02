"use client";

// Settings → Voice: clone a voice through the active engine (066 FR-014, C-5,
// C-7; mockup screen 4). The reference is a path in Files — there is no VFS
// file picker; OmniVoice's clone fields are the precedent — and an upload or a
// mic recording is saved to that path first, so it stays with what it voices.
// The engine's refusal is shown in its own words.
//
// The recording picked — an upload, a recording, or a path in Files when the
// path field is left — is transcribed into "What is said in it" unless the
// user typed into it (066 FR-016): "Transcribing…" while it runs, a failure
// under the field, which stays editable; Clone never waits for it.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AudioLines, Mic, Square, Upload } from "lucide-react";
import { Overlay } from "@/components/ui/Overlay";
import { bytesToBase64, cloneVoiceRequest } from "@/lib/voice/client/voice-library";
import { startReferenceRecording, type ReferenceRecorder as Recorder } from "@/lib/voice/client/reference-recorder";
import { microphoneErrorText } from "@/lib/voice/client/microphone";
import type { CloneAudio, EngineVoices } from "@/lib/voice/types";
import { useTranscriptAutofill } from "./useTranscriptAutofill";

const INPUT = "w-full rounded-md border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-sm text-white/90 outline-none focus:border-white/20 focus:bg-white/[0.08]";
const LABEL = "mb-1 block text-xs text-white/60";
const BTN = "flex shrink-0 items-center gap-1 rounded-md bg-white/10 px-3 py-1.5 text-xs text-white/70 hover:bg-white/15 disabled:opacity-40";

/** Bytes waiting to be saved to the path when the user clones. */
interface PendingBytes {
  bytes: Uint8Array;
  mimeType: string;
  what: string;
}

export function CloneVoiceDialog({ engine, onClose, onCloned }: { engine: EngineVoices; onClose: () => void; onCloned: () => void }) {
  const titleId = useId();
  const [label, setLabel] = useState("");
  const [path, setPath] = useState("");
  const { state: said, typed, picked } = useTranscriptAutofill();
  const transcript = said.text;
  /** The path last transcribed, so leaving the field unchanged asks nothing. */
  const pickedPath = useRef("");
  const [pending, setPending] = useState<PendingBytes | null>(null);
  const [recorder, setRecorder] = useState<Recorder | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<Recorder | null>(null);

  // Closing mid-recording releases the microphone.
  useEffect(() => () => {
    const live = recorderRef.current;
    if (live) void live.cancel().then(undefined, (err: Error) => console.warn("[voice] the recording could not be stopped:", err.message));
  }, []);

  const onFile = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setPending({ bytes: new Uint8Array(await file.arrayBuffer()), mimeType: file.type, what: file.name });
    if (!path.trim()) setPath(`/Voices/${file.name}`);
    picked({ bytes: file });
  }, [path, picked]);

  const toggleRecording = useCallback(async () => {
    setError(null);
    if (recorder) {
      const recorded = await recorder.stop();
      recorderRef.current = null;
      setRecorder(null);
      setPending({ bytes: recorded.wav, mimeType: "audio/wav", what: `a ${(recorded.durationMs / 1000).toFixed(1)} s recording` });
      if (!path.trim()) setPath(`/Voices/${label.trim() || "voice"}.wav`);
      picked({ bytes: new Blob([recorded.wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }) });
      return;
    }
    try {
      const started = await startReferenceRecording();
      recorderRef.current = started;
      setRecorder(started);
    } catch (err) {
      // Named by the one opener (067 A-9): refused, absent, insecure page…
      setError(microphoneErrorText(err));
    }
  }, [recorder, path, label, picked]);

  // A path in Files is picked when the field is left with a new path — and is
  // only the source while no upload or recording waits to be saved there.
  const onPathLeft = useCallback(() => {
    const at = path.trim();
    if (!at || pending || at === pickedPath.current) return;
    pickedPath.current = at;
    picked({ path: at });
  }, [path, pending, picked]);

  const clone = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const audio: CloneAudio = pending
        ? { path: path.trim(), bytes: bytesToBase64(pending.bytes), ...(pending.mimeType ? { mimeType: pending.mimeType } : {}) }
        : { path: path.trim() };
      await cloneVoiceRequest({ engine: engine.engine, label: label.trim(), transcript: transcript.trim(), audio });
      onCloned();
    } catch (err) {
      // The engine's own words (US4 AS-4).
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, [pending, path, label, transcript, engine.engine, onCloned]);

  const ready = !!label.trim() && !!path.trim() && !!transcript.trim() && !recorder;
  return (
    <Overlay onDismiss={busy ? () => undefined : onClose} labelledBy={titleId} panelClassName="w-[480px] max-w-[92vw] rounded-2xl border border-white/10 bg-[#15171e] p-6 text-sm shadow-2xl">
      <div className="mb-3 flex items-center gap-2">
        <AudioLines className="h-4 w-4 text-white/60" aria-hidden />
        <h3 id={titleId} className="text-sm font-semibold">Clone a voice with {engine.displayName}</h3>
      </div>
      <div className="space-y-3">
        <div>
          <label className={LABEL} htmlFor={`${titleId}-name`}>Name</label>
          <input id={`${titleId}-name`} data-testid="clone-voice-name" className={INPUT} value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div>
          <label className={LABEL} htmlFor={`${titleId}-path`}>Reference recording (a file in Files)</label>
          <div className="flex gap-2">
            <input
              id={`${titleId}-path`}
              data-testid="clone-voice-path"
              className={INPUT}
              value={path}
              placeholder="/Characters/Mira/voice.wav"
              onChange={(e) => setPath(e.target.value)}
              onBlur={onPathLeft}
            />
            <button type="button" className={BTN} disabled={busy || !!recorder} onClick={() => fileInput.current?.click()}>
              <Upload className="h-3 w-3" aria-hidden /> Upload
            </button>
            <button type="button" className={BTN} disabled={busy} onClick={() => void toggleRecording()}>
              {recorder ? <Square className="h-3 w-3" aria-hidden /> : <Mic className="h-3 w-3" aria-hidden />} {recorder ? "Stop" : "Record"}
            </button>
            <input ref={fileInput} type="file" data-testid="clone-voice-upload" accept=".wav,.mp3,.flac,.ogg,.webm,audio/*" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
          </div>
          <p className="mt-1 text-[11px] text-white/35">
            {recorder
              ? "Recording… speak the transcript, then Stop."
              : pending
                ? `${pending.what} — saved to this path when you clone, so the reference stays with what it voices.`
                : "An upload or a recording is saved to this path first, so the reference stays with what it voices."}
          </p>
        </div>
        <div>
          <label className={LABEL} htmlFor={`${titleId}-text`}>
            What is said in it
            {said.status === "transcribing" && <span data-testid="clone-voice-transcribing" className="ml-2 text-white/40">Transcribing…</span>}
          </label>
          <textarea
            id={`${titleId}-text`}
            data-testid="clone-voice-transcript"
            rows={3}
            className={INPUT}
            value={transcript}
            placeholder={said.status === "transcribing" ? "Transcribing…" : undefined}
            onChange={(e) => typed(e.target.value)}
          />
          {said.status === "error" && (
            <p data-testid="clone-voice-transcribe-error" className="mt-1 text-xs text-rose-400">Could not transcribe: {said.error}</p>
          )}
        </div>
        {error && <p data-testid="clone-voice-error" className="mt-1 text-xs text-rose-400">✗ {engine.displayName}: {error}</p>}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" disabled={busy} onClick={onClose} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
          Cancel
        </button>
        <button
          type="button"
          data-testid="clone-voice-submit"
          disabled={busy || !ready}
          onClick={() => void clone()}
          className="rounded-md bg-[#5b8cff] px-3 py-1.5 text-xs text-white hover:bg-[#4a7be8] disabled:opacity-40"
        >
          {busy ? "Cloning…" : "Clone"}
        </button>
      </div>
    </Overlay>
  );
}
