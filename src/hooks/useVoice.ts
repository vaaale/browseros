"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useChatState } from "@/lib/assistant/client/chat-store";
import { sendMessage, stopRun } from "@/lib/assistant/client/run-client";
import { useVoiceConfig, loadVoiceConfig, patchVoiceConfig } from "@/lib/voice/client/config-store";
import { desktopSpeech } from "@/lib/voice/client/desktop-speech";
import { transcribeRequest } from "@/lib/voice/client/transcribe";
import { encodeWAV } from "@/lib/voice/client/wav";
import { openMicrophone, microphoneErrorText } from "@/lib/voice/client/microphone";
import { speechErrorText } from "@/lib/voice/client/speech-error";
import type { VoiceConfig, VoiceStatus, VoiceActivationMode, VoiceOutputMode } from "@/lib/voice/types";
import type { MicVAD } from "@ricky0123/vad-web";

export interface UseVoiceOptions {
  conversationId: string;
  agentId: string;
  /** PTT dictation callback — receives the transcript instead of auto-submitting.
   *  Ignored by the always-on session loop, which always submits to the agent. */
  onTranscript?: (transcript: string) => void;
  onError?: (error: string) => void;
  ensureConversation?: () => Promise<string>;
}

export interface UseVoiceReturn {
  status: VoiceStatus;
  transcript: string;
  error: string | null;
  stream: MediaStream | null;
  config: VoiceConfig | null;
  activationMode: VoiceActivationMode;
  /** How replies reach the user: off / audio / avatar (the speaker + video toggles). */
  voiceOutput: VoiceOutputMode;
  setVoiceOutput: (mode: VoiceOutputMode) => Promise<void>;
  isActive: boolean;
  startListening: () => Promise<void>;
  stopListening: () => void;
  stopSpeaking: () => void;
  activate: () => void;
  deactivate: () => void;
}

// Energy-based VAD. vadThreshold (0.1–1.0 sensitivity): higher → lower energy
// ceiling → triggers on quieter sounds.
const VAD_MAX_ENERGY = 0.04;
const VAD_POLL_INTERVAL_MS = 100;
// PTT only: suppress the silence detector briefly so the user has time to
// start speaking after clicking the mic.
const PTT_MIN_RECORDING_MS = 1500;
// Pre-roll: audio kept from BEFORE speech detection. The VAD needs a few
// hundred ms to trigger, so without pre-roll the first word ("hey…") is
// clipped from every clip and short wake words never match.
const PRE_ROLL_MS = 600;
// Hard cap on a single utterance recording.
const MAX_UTTERANCE_MS = 60_000;
// ScriptProcessor buffer size (samples). 4096 @ 48 kHz ≈ 85 ms per callback.
const PCM_BUFFER_SIZE = 4096;

const MIC_CONSTRAINTS: MediaStreamConstraints = {
  // Echo cancellation keeps the assistant's own TTS (from speakers) from
  // triggering the VAD and self-interrupting.
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

function measureRMS(analyser: AnalyserNode): number {
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (const v of data) { const n = (v - 128) / 128; sum += n * n; }
  return Math.sqrt(sum / data.length);
}

function pcmRMS(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) { const v = samples[i]!; sum += v * v; }
  return Math.sqrt(sum / samples.length);
}



/** Release an AudioContext. Closing one that is already closed is a no-op
 *  (the state check); any other failure is logged — the mic stays usable. */
function closeAudioContext(ctx: AudioContext): void {
  if (ctx.state === "closed") return;
  ctx.close().then(undefined, (err: Error) => console.warn("[voice] could not close an AudioContext:", err.message));
}

// Whisper adds punctuation/casing freely ("Hey, Bos!"), so wake-word matching
// must compare punctuation-free, whitespace-collapsed lowercase text.
function normalizeSpeech(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

// Whisper (trained on YouTube captions) hallucinates a small predictable set
// of phrases on residual noise/near-silence — >50% of noise hallucinations are
// the top ~10 phrases (arXiv 2501.11378). A transcript that IS one of these
// (normalized, whole-message match) is discarded, never submitted.
const WHISPER_HALLUCINATIONS = new Set([
  "you",
  "bye",
  "so",
  "uh",
  "thank you",
  "thank you bye",
  "thanks for watching",
  "thank you for watching",
  "please subscribe",
  "please like and subscribe",
  "subtitles by the amara org community",
  "the end",
]);

function isHallucinatedTranscript(normalized: string): boolean {
  return WHISPER_HALLUCINATIONS.has(normalized);
}

interface ActiveRecording {
  recorder: MediaRecorder;
  chunks: Blob[];
}

export function useVoice({
  conversationId,
  agentId,
  onTranscript,
  onError,
  ensureConversation,
}: UseVoiceOptions): UseVoiceReturn {
  const [status, setStatus] = useState<VoiceStatus>("idle");
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [isActive, setIsActive] = useState(false);

  // Shared with the Settings tab and the presence host — one copy, so no consumer
  // can act on a stale view of whether output is on (033 §9a).
  const config = useVoiceConfig();

  const voiceOutput: VoiceOutputMode = config?.voiceOutput ?? "off";

  // Mirror status in a ref so audio callbacks read the live value.
  const statusRef = useRef<VoiceStatus>("idle");
  const setStatusBoth = useCallback((s: VoiceStatus) => {
    statusRef.current = s;
    setStatus(s);
  }, []);

  // ALL config values as refs — audio callbacks must never capture stale closures.
  const configRef = useRef<VoiceConfig | null>(null);
  const silenceCeilingRef = useRef(0.01);
  const minSilenceMsRef = useRef(700);
  const interruptGraceMsRef = useRef(2000);
  const awakeTimeoutMsRef = useRef(5000);
  useEffect(() => {
    configRef.current = config;
    silenceCeilingRef.current = (1 - (config?.vadThreshold ?? 0.75)) * VAD_MAX_ENERGY;
    minSilenceMsRef.current = config?.minSilenceMs ?? 700;
    interruptGraceMsRef.current = config?.interruptGraceMs ?? 2000;
    awakeTimeoutMsRef.current = config?.awakeTimeoutMs ?? 5000;
  }, [config]);

  // Latest-value refs for caller-supplied props. Callers often pass inline
  // arrows (new identity every parent render — ChatInputV2 re-renders on every
  // run event). If these lived in dependency arrays, every parent render would
  // recreate our callbacks and re-fire cleanup effects, tearing down a live
  // session mid-conversation. All internal callbacks read these refs instead.
  const onTranscriptRef = useRef(onTranscript);
  const onErrorRef = useRef(onError);
  const ensureConversationRef = useRef(ensureConversation);
  const conversationIdRef = useRef(conversationId);
  const agentIdRef = useRef(agentId);
  useEffect(() => {
    onTranscriptRef.current = onTranscript;
    onErrorRef.current = onError;
    ensureConversationRef.current = ensureConversation;
    conversationIdRef.current = conversationId;
    agentIdRef.current = agentId;
  });

  // Always-on session refs. The source node is held strongly — without a
  // reference some browsers GC it, silently disconnecting the audio graph.
  const sessionStreamRef = useRef<MediaStream | null>(null);
  const sessionAudioCtxRef = useRef<AudioContext | null>(null);
  const sessionProcRef = useRef<ScriptProcessorNode | null>(null);
  const sessionSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  // Primary VAD engine: Silero neural VAD (null when the energy fallback runs).
  const sileroVADRef = useRef<MicVAD | null>(null);
  const speechActiveRef = useRef(false);
  const silenceStartRef = useRef<number | null>(null);
  const forceCommitRef = useRef(false);
  const isActiveRef = useRef(false);

  // Awake state (wake word heard; green mic; 5 s inactivity window)
  const awakeRef = useRef(false);
  const awakeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Push-to-talk refs
  const ptRecRef = useRef<ActiveRecording | null>(null);
  const ptStreamRef = useRef<MediaStream | null>(null);
  const ptVADRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const ptAudioCtxRef = useRef<AudioContext | null>(null);
  const ptSilenceStartRef = useRef<number | null>(null);

  // Key-to-talk refs. The mic stream is opened once on activate() so the first
  // keydown doesn't stall behind a permission prompt or getUserMedia latency;
  // MediaRecorder starts/stops per key press/release.
  const keyStreamRef = useRef<MediaStream | null>(null);
  const keyRecRef = useRef<ActiveRecording | null>(null);


  // Interruption combining
  const lastSubmittedRef = useRef("");
  const isInterruptingRef = useRef(false);
  // When the FIRST TTS audio of the current turn started playing. Barge-ins
  // within interruptGraceMs of this amend + resubmit; later ones start a new turn.
  const speakingStartedAtRef = useRef<number | null>(null);

  // The conversation's run, for the turn lifecycle. Its SPEECH is the desktop
  // speaker's (061): run-client hands every reply to it, and this hook only
  // follows whether that speaker is speaking this conversation's run.
  const chatState = useChatState(conversationId);
  const runIdRef = useRef(chatState.runId);
  const prevRunningRef = useRef(false);
  // Live mirror of chatState.running for stable callbacks (is_generating).
  const runningRef = useRef(false);

  const showError = useCallback((msg: string) => {
    console.warn("[voice]", msg);
    setError(msg);
    onErrorRef.current?.(msg);
    setTimeout(() => setError(null), 6000);
  }, []);

  // Push threshold changes into a live Silero VAD instance (callback, not
  // effect — the React Compiler forbids mutating refs it sees read in effects).
  const applyVADOptions = useCallback((cfg: VoiceConfig) => {
    sileroVADRef.current?.setOptions({
      positiveSpeechThreshold: cfg.vadThreshold,
      negativeSpeechThreshold: Math.max(0.05, cfg.vadThreshold - 0.15),
      redemptionMs: cfg.minSilenceMs,
    });
  }, []);

  // A live VAD instance has to be told about threshold changes from anywhere.
  useEffect(() => {
    if (config) applyVADOptions(config);
  }, [config, applyVADOptions]);

  // The store de-duplicates concurrent loads, so every mount can just ask.
  useEffect(() => {
    const id = setTimeout(() => void loadVoiceConfig(), 0);
    return () => clearTimeout(id);
  }, []);

  // ── Awake lifecycle ─────────────────────────────────────────────────────────

  const clearAwakeTimeout = useCallback(() => {
    if (awakeTimeoutRef.current) { clearTimeout(awakeTimeoutRef.current); awakeTimeoutRef.current = null; }
  }, []);

  const armAwakeTimeout = useCallback(() => {
    clearAwakeTimeout();
    awakeTimeoutRef.current = setTimeout(() => {
      awakeTimeoutRef.current = null;
      if (!isActiveRef.current) return;
      // Only demote when idle-awake; mid-turn the ready-status restore re-arms.
      if (statusRef.current === "awake") {
        awakeRef.current = false;
        setStatusBoth("dormant");
      }
    }, awakeTimeoutMsRef.current);
  }, [clearAwakeTimeout, setStatusBoth]);

  /** Unconditional: set the session's ready state (awake with timer, or dormant). */
  const setReadyStatus = useCallback(() => {
    speakingStartedAtRef.current = null;
    if (!isActiveRef.current) { setStatusBoth("idle"); return; }
    if (awakeRef.current) { setStatusBoth("awake"); armAwakeTimeout(); }
    else setStatusBoth("dormant");
  }, [armAwakeTimeout, setStatusBoth]);

  /** Guarded: restore ready state only from turn-terminal states. Never clobbers
   *  listening/transcribing (a new turn may have started via interruption).
   *  While the run is still generating (TTS drained faster than the LLM), the
   *  correct state is "thinking", not ready — more sentences are coming. */
  const restoreReadyStatus = useCallback(() => {
    if (statusRef.current !== "thinking" && statusRef.current !== "speaking") return;
    if (runningRef.current) { setStatusBoth("thinking"); return; }
    setReadyStatus();
  }, [setReadyStatus, setStatusBoth]);


  // ── TTS ─────────────────────────────────────────────────────────────────────

  /** Stop ALL speech — the desktop has one speaker, and the user talking over
   *  it, or turning it off, means silence (061 US2 AS-3). The engine is told
   *  too (the controller's interrupt). */
  const stopSpeaking = useCallback(() => {
    desktopSpeech().stopAll();
  }, []);

  const setVoiceOutput = useCallback(async (mode: VoiceOutputMode) => {
    // Turning output down must silence what is already playing, not just stop
    // the next segment.
    if (mode === "off") stopSpeaking();
    try {
      await patchVoiceConfig({ voiceOutput: mode });
    } catch (e) {
      showError(`Could not change voice output: ${(e as Error).message}`);
    }
  }, [stopSpeaking, showError]);

  // ── Auto-submit (session mode) ──────────────────────────────────────────────

  const autoSubmit = useCallback(async (text: string) => {
    if (!text.trim()) { setReadyStatus(); return; }
    speakingStartedAtRef.current = null; // new turn — reset the speech clock
    setStatusBoth("thinking");
    const ensure = ensureConversationRef.current;
    const convId = conversationIdRef.current || (ensure ? await ensure() : "");
    if (!convId) {
      showError("Voice: no active conversation to submit to");
      setReadyStatus();
      return;
    }
    const res = await sendMessage(convId, agentIdRef.current, text);
    if (!res.ok) {
      showError(`Send failed: ${res.error}`);
      setReadyStatus();
    }
    // On success, status leaves "thinking" via TTS or the run-finish watcher.
  }, [showError, setReadyStatus, setStatusBoth]);

  // ── Transcription ───────────────────────────────────────────────────────────

  const transcribeBlob = useCallback(async (blob: Blob): Promise<string> => {
    try {
      return (await transcribeRequest({ bytes: blob })).transcript.trim();
    } catch (err) {
      throw new Error(`STT: ${(err as Error).message}`, { cause: err });
    }
  }, []);

  // ── Clip processing (shared by both VAD engines) ───────────────────────────

  const backToReady = useCallback(() => {
    if (!isActiveRef.current) return;
    if (awakeRef.current) { setStatusBoth("awake"); armAwakeTimeout(); }
    else setStatusBoth("dormant");
  }, [armAwakeTimeout, setStatusBoth]);

  const processUtterance = useCallback(async (blob: Blob) => {
    if (!isActiveRef.current) return;
    setStatusBoth("transcribing");
    try {
      const text = await transcribeBlob(blob);
      setTranscript(text);
      const wasInterrupting = isInterruptingRef.current;
      isInterruptingRef.current = false;
      // Discard empties and known Whisper noise-hallucinations ("Thank you.",
      // "Thanks for watching!", …) so residual noise never reaches the agent.
      if (!text || isHallucinatedTranscript(normalizeSpeech(text))) { backToReady(); return; }

      // Requirement: an interrupting utterance is appended to the previous
      // message and the combined message is submitted again.
      const message = wasInterrupting && lastSubmittedRef.current
        ? `${lastSubmittedRef.current} ${text}`
        : text;
      lastSubmittedRef.current = message;
      await autoSubmit(message);
    } catch (e) {
      showError((e as Error).message);
      backToReady();
    }
  }, [transcribeBlob, autoSubmit, backToReady, showError, setStatusBoth]);

  const processWakeWordClip = useCallback(async (blob: Blob) => {
    if (!isActiveRef.current) return;
    setStatusBoth("transcribing");
    try {
      const raw = await transcribeBlob(blob);
      const norm = normalizeSpeech(raw);
      const wake = normalizeSpeech(configRef.current?.wakeWord ?? "hey bos");

      if (!wake || !norm.includes(wake)) {
        // No wake word — discard and keep waiting.
        if (isActiveRef.current) setStatusBoth("dormant");
        return;
      }

      // Wake word heard — submit the WHOLE utterance (wake word included).
      // "hey bos, check my email" reads naturally to the agent, and a bare
      // "hey bos" gets a spoken reply ("Yes?") instead of a silent state
      // change. The awake window (green mic) arms after the turn resolves.
      awakeRef.current = true;
      setTranscript(raw);
      lastSubmittedRef.current = raw;
      await autoSubmit(raw);
    } catch (e) {
      showError((e as Error).message);
      if (isActiveRef.current) setStatusBoth("dormant");
    }
  }, [transcribeBlob, autoSubmit, showError, setStatusBoth]);

  const handleClip = useCallback((blob: Blob) => {
    const wakeWordMode = configRef.current?.activationMode === "wake-word";
    const isWakeWordClip = wakeWordMode && !awakeRef.current;
    if (isWakeWordClip) void processWakeWordClip(blob);
    else void processUtterance(blob);
  }, [processWakeWordClip, processUtterance]);

  // Speech-onset handling: barge-in decision + status. Shared by both engines.
  // Two interruption intents, decided by how much of the answer the user has
  // actually HEARD:
  //  - still generating, or speaking for < interruptGraceMs → the user is
  //    amending their question: cancel, concatenate, resubmit combined.
  //  - speaking past the grace window → the user heard the answer and is
  //    responding: stop the audio, cancel the rest, submit as a NEW turn.
  const handleSpeechStart = useCallback(() => {
    if (!isActiveRef.current) return;
    if (statusRef.current === "thinking" || statusRef.current === "speaking") {
      const heardMs = speakingStartedAtRef.current !== null
        ? Date.now() - speakingStartedAtRef.current
        : 0;
      const withinGrace = statusRef.current === "thinking" || heardMs < interruptGraceMsRef.current;
      isInterruptingRef.current = withinGrace;
      stopSpeaking();
      const convId = conversationIdRef.current;
      // stopRun reports a refused stop in the chat itself; it never rejects.
      if (convId) void stopRun(convId);
    }
    if (statusRef.current !== "transcribing") {
      setStatusBoth("listening");
      clearAwakeTimeout(); // don't let the awake window expire mid-utterance
    }
  }, [stopSpeaking, setStatusBoth, clearAwakeTimeout]);

  // ── Session (always-on continuous loop) ─────────────────────────────────────
  //
  // Primary engine: Silero VAD (@ricky0123/vad-web, ONNX in an AudioWorklet).
  // A neural VAD classifies SPEECH probability rather than energy, so ambient
  // noise (keyboards, fans, music, HVAC) no longer triggers spurious
  // utterances the way the old RMS gate did. onSpeechEnd delivers the whole
  // utterance at 16 kHz including pre-speech padding — pre-roll built in.
  //
  // Fallback engine: the original energy/RMS ScriptProcessor ring buffer, used
  // only if the Silero assets (public/vad/, see tools/copy-vad-assets.mjs)
  // fail to load. Degraded (noise-sensitive) but functional.

  const stopSession = useCallback(() => {
    clearAwakeTimeout();
    awakeRef.current = false;
    if (sileroVADRef.current) {
      void sileroVADRef.current.destroy();
      sileroVADRef.current = null;
    }
    if (sessionProcRef.current) {
      sessionProcRef.current.onaudioprocess = null;
      sessionProcRef.current.disconnect();
      sessionProcRef.current = null;
    }
    if (sessionSourceRef.current) {
      sessionSourceRef.current.disconnect();
      sessionSourceRef.current = null;
    }
    if (sessionAudioCtxRef.current) { closeAudioContext(sessionAudioCtxRef.current); sessionAudioCtxRef.current = null; }
    sessionStreamRef.current?.getTracks().forEach((t) => t.stop());
    sessionStreamRef.current = null;
    speechActiveRef.current = false;
    silenceStartRef.current = null;
    forceCommitRef.current = false;
    setStream(null);
  }, [clearAwakeTimeout]);

  // Fallback: energy/RMS VAD over a ScriptProcessor PCM ring buffer.
  const startEnergySession = useCallback((mediaStream: MediaStream) => {
    const ctx = new AudioContext();
    sessionAudioCtxRef.current = ctx;
    const source = ctx.createMediaStreamSource(mediaStream);
    sessionSourceRef.current = source;
    const proc = ctx.createScriptProcessor(PCM_BUFFER_SIZE, 1, 1);
    sessionProcRef.current = proc;
    source.connect(proc);
    // ScriptProcessor must be connected to run; we never write the output
    // buffer, so nothing is audible (no feedback).
    proc.connect(ctx.destination);

    const sampleRate = ctx.sampleRate;
    const chunkMs = (PCM_BUFFER_SIZE / sampleRate) * 1000;
    const preRollChunks = Math.max(1, Math.ceil(PRE_ROLL_MS / chunkMs));
    const maxChunks = Math.ceil(MAX_UTTERANCE_MS / chunkMs);
    let ring: Float32Array[] = [];

    const commitClip = () => {
      const chunks = ring;
      ring = [];
      speechActiveRef.current = false;
      silenceStartRef.current = null;
      forceCommitRef.current = false;
      if (chunks.length === 0) return;
      handleClip(encodeWAV(chunks, sampleRate));
    };

    proc.onaudioprocess = (e) => {
      if (!isActiveRef.current) return;
      const input = e.inputBuffer.getChannelData(0);
      // Copy — the engine reuses the underlying buffer between callbacks.
      ring.push(new Float32Array(input));
      const rms = pcmRMS(input);
      const speaking = rms >= silenceCeilingRef.current;

      if (!speechActiveRef.current) {
        // Idle: keep only the pre-roll window.
        if (ring.length > preRollChunks) ring.splice(0, ring.length - preRollChunks);
        if (speaking) {
          speechActiveRef.current = true;
          silenceStartRef.current = null;
          handleSpeechStart();
        }
      } else {
        if (forceCommitRef.current || ring.length >= maxChunks) {
          commitClip();
          return;
        }
        if (speaking) {
          silenceStartRef.current = null;
        } else if (silenceStartRef.current === null) {
          silenceStartRef.current = Date.now();
        } else if (Date.now() - silenceStartRef.current >= minSilenceMsRef.current) {
          commitClip();
        }
      }
    };
  }, [handleClip, handleSpeechStart]);

  const startSession = useCallback(async () => {
    if (sessionStreamRef.current || sileroVADRef.current) return;
    try {
      // Primary: Silero neural VAD. Assets are self-hosted under /vad/.
      const { MicVAD } = await import("@ricky0123/vad-web");
      const threshold = configRef.current?.vadThreshold ?? 0.75;
      const vad = await MicVAD.new({
        model: "v5",
        baseAssetPath: "/vad/",
        onnxWASMBasePath: "/vad/",
        getStream: async () => {
          const s = await openMicrophone(MIC_CONSTRAINTS);
          sessionStreamRef.current = s;
          setStream(s);
          return s;
        },
        // vadThreshold IS the Silero speech probability threshold here:
        // higher = stricter = fewer false triggers from ambient noise.
        positiveSpeechThreshold: threshold,
        negativeSpeechThreshold: Math.max(0.05, threshold - 0.15),
        redemptionMs: minSilenceMsRef.current,
        preSpeechPadMs: PRE_ROLL_MS,
        minSpeechMs: 250, // discard sub-250ms blips (clicks, pops) as misfires
        submitUserSpeechOnPause: true, // pause() flushes an in-flight utterance
        startOnLoad: false,
        // React on CONFIRMED speech (past minSpeechMs), not tentative onset —
        // a noise blip must never cancel a running generation.
        onSpeechRealStart: () => handleSpeechStart(),
        onSpeechEnd: (audio: Float32Array) => {
          if (!isActiveRef.current) return;
          handleClip(encodeWAV([audio], 16000));
        },
        onVADMisfire: () => { /* state never changed — nothing to undo */ },
      });
      sileroVADRef.current = vad;
      await vad.start();
    } catch (e) {
      // Fallback: energy VAD (noise-sensitive but dependency-free).
      console.warn("[voice] Silero VAD unavailable, falling back to energy VAD:", (e as Error).message);
      try {
        const mediaStream = await openMicrophone(MIC_CONSTRAINTS);
        sessionStreamRef.current = mediaStream;
        setStream(mediaStream);
        startEnergySession(mediaStream);
      } catch (micErr) {
        showError(microphoneErrorText(micErr));
        setStatusBoth("idle");
        setIsActive(false);
        isActiveRef.current = false;
      }
    }
  }, [startEnergySession, handleClip, handleSpeechStart, showError, setStatusBoth]);

  // ── Key-to-talk (hold configured key to record, release to submit) ─────────
  //
  // Session-shaped like always-on (engine-session lifecycle + auto-submit +
  // barge-in), but the wake-word/VAD gate is replaced by a global keydown /
  // keyup handler on config.activationKey. The mic stream stays open across
  // key presses so the first keydown doesn't stall behind getUserMedia; each
  // key press start/stops a MediaRecorder and pipes the resulting blob into
  // the same handleClip → processUtterance → autoSubmit path used by the
  // always-on session (isWakeWordClip is false in "key" mode, so no wake-word
  // gate applies).
  //
  // Global key listeners are installed while isActive && mode === "key" — see
  // the useEffect below.

  const startKeySession = useCallback(async () => {
    if (keyStreamRef.current) return;
    try {
      const mediaStream = await openMicrophone(MIC_CONSTRAINTS);
      keyStreamRef.current = mediaStream;
    } catch (e) {
      showError(microphoneErrorText(e));
      setStatusBoth("idle");
      setIsActive(false);
      isActiveRef.current = false;
    }
  }, [showError, setStatusBoth]);

  const stopKeySession = useCallback(() => {
    // Force-stop an in-flight recording so its onstop doesn't reference a
    // now-closed stream. The onstop handler itself is a no-op when not active.
    const rec = keyRecRef.current;
    // stop() only throws on an inactive recorder, which the state check excludes.
    if (rec && rec.recorder.state !== "inactive") rec.recorder.stop();
    keyRecRef.current = null;
    keyStreamRef.current?.getTracks().forEach((t) => t.stop());
    keyStreamRef.current = null;
    setStream(null);
  }, []);

  const startKeyRecording = useCallback(() => {
    if (!isActiveRef.current) return;
    if (statusRef.current === "listening" || statusRef.current === "transcribing") return;
    const stream = keyStreamRef.current;
    if (!stream) return;
    // Barge-in — cancel a running TTS / generation, route interruption combining.
    handleSpeechStart();
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream, { mimeType });
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      const rec = keyRecRef.current;
      keyRecRef.current = null;
      if (!isActiveRef.current) return;
      if (chunks.length === 0) { backToReady(); return; }
      const mt = rec?.recorder.mimeType || mimeType;
      handleClip(new Blob(chunks, { type: mt }));
    };
    recorder.start(100);
    keyRecRef.current = { recorder, chunks };
    setStream(stream);
    setStatusBoth("listening");
  }, [handleSpeechStart, handleClip, backToReady, setStatusBoth]);

  const stopKeyRecording = useCallback(() => {
    const rec = keyRecRef.current;
    if (!rec || rec.recorder.state === "inactive") return;
    rec.recorder.stop(); // onstop → handleClip → processUtterance → autoSubmit
  }, []);

  // Global keydown/keyup for key-to-talk. Installed only while a key-mode
  // session is active. Reads config through the ref so a key change in
  // Settings takes effect without re-registering the listeners.
  useEffect(() => {
    if (!isActive) return;
    if (configRef.current?.activationMode !== "key") return;
    const onDown = (e: KeyboardEvent) => {
      const cfg = configRef.current;
      if (!cfg || cfg.activationMode !== "key") return;
      if (e.code !== (cfg.activationKey || "ControlLeft")) return;
      if (e.repeat) return;
      startKeyRecording();
    };
    const onUp = (e: KeyboardEvent) => {
      const cfg = configRef.current;
      if (!cfg || cfg.activationMode !== "key") return;
      if (e.code !== (cfg.activationKey || "ControlLeft")) return;
      stopKeyRecording();
    };
    document.addEventListener("keydown", onDown);
    document.addEventListener("keyup", onUp);
    return () => {
      document.removeEventListener("keydown", onDown);
      document.removeEventListener("keyup", onUp);
    };
  }, [isActive, startKeyRecording, stopKeyRecording]);

  // ── Push-to-talk (dictation) ────────────────────────────────────────────────

  const stopPTT = useCallback(() => {
    if (ptVADRef.current) { clearInterval(ptVADRef.current); ptVADRef.current = null; }
    if (ptAudioCtxRef.current) { closeAudioContext(ptAudioCtxRef.current); ptAudioCtxRef.current = null; }
    ptSilenceStartRef.current = null;
    const rec = ptRecRef.current;
    if (!rec || rec.recorder.state === "inactive") return;
    ptRecRef.current = null;
    ptStreamRef.current?.getTracks().forEach((t) => t.stop());
    ptStreamRef.current = null;
    setStream(null);

    const mimeType = rec.recorder.mimeType || "audio/webm";
    rec.recorder.onstop = async () => {
      setStatusBoth("transcribing");
      try {
        const blob = new Blob(rec.chunks, { type: mimeType });
        const text = await transcribeBlob(blob);
        setTranscript(text);
        onTranscriptRef.current?.(text);
      } catch (e) {
        showError((e as Error).message);
      } finally {
        setStatusBoth("idle");
      }
    };
    rec.recorder.stop();
  }, [transcribeBlob, showError, setStatusBoth]);

  const startListening = useCallback(async () => {
    if (statusRef.current === "listening") return;
    try {
      const mediaStream = await openMicrophone(MIC_CONSTRAINTS);
      ptStreamRef.current = mediaStream;
      setStream(mediaStream);

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(mediaStream, { mimeType });
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      recorder.start(100);
      ptRecRef.current = { recorder, chunks };
      setStatusBoth("listening");

      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(mediaStream).connect(analyser);
      ptAudioCtxRef.current = ctx;
      const startedAt = Date.now();

      ptVADRef.current = setInterval(() => {
        if (Date.now() - startedAt < PTT_MIN_RECORDING_MS) return;
        const rms = measureRMS(analyser);
        if (rms < silenceCeilingRef.current) {
          if (ptSilenceStartRef.current === null) ptSilenceStartRef.current = Date.now();
          else if (Date.now() - ptSilenceStartRef.current > minSilenceMsRef.current) {
            stopPTT();
          }
        } else {
          ptSilenceStartRef.current = null;
        }
      }, VAD_POLL_INTERVAL_MS);
    } catch (e) {
      showError(microphoneErrorText(e));
    }
  }, [stopPTT, showError, setStatusBoth]);

  const stopListening = useCallback(() => {
    if (isActiveRef.current) {
      // Key-to-talk: force-stop the in-flight hold-to-record recording; its
      // onstop commits the utterance the same way a key release would.
      if (configRef.current?.activationMode === "key") {
        stopKeyRecording();
        return;
      }
      // Session mode: force-commit the in-flight recording as an utterance.
      const vad = sileroVADRef.current;
      if (vad) {
        // pause() flushes the current segment to onSpeechEnd
        // (submitUserSpeechOnPause: true), then listening resumes.
        void vad.pause().then(() => { if (isActiveRef.current) void vad.start(); });
      } else {
        forceCommitRef.current = true; // energy fallback path
      }
    } else {
      stopPTT();
    }
  }, [stopPTT, stopKeyRecording]);

  // ── Activate / deactivate ───────────────────────────────────────────────────

  const activate = useCallback(() => {
    isActiveRef.current = true;
    setIsActive(true);
    setStatusBoth("dormant");
    // Key-to-talk skips the VAD/wake-word session — it opens the mic once and
    // then listens for the configured key (see the effect above). Otherwise
    // fall through to the always-on Silero session.
    if (configRef.current?.activationMode === "key") {
      void startKeySession();
    } else {
      void startSession();
    }
  }, [startSession, startKeySession, setStatusBoth]);

  const deactivate = useCallback(() => {
    isActiveRef.current = false;
    setIsActive(false);
    stopSpeaking();
    stopSession();
    stopKeySession();
    lastSubmittedRef.current = "";
    isInterruptingRef.current = false;
    speakingStartedAtRef.current = null;
    setStatusBoth("idle");
  }, [stopSpeaking, stopSession, stopKeySession, setStatusBoth]);

  // ── Speech status + turn lifecycle ──────────────────────────────────────────
  //
  // Replies are spoken by the desktop's one speaker (061), not here: this hook
  // once owned a queue and a player, and the Assistant and Build Studio each
  // mounted one, so two live replies were spoken over each other. What stays
  // here is the TURN: "speaking" while the speaker is speaking THIS
  // conversation's run — never because an app's character is talking, which
  // would make a barge-in amend the Assistant's message — and back to ready
  // when it stops.

  useEffect(() => {
    runIdRef.current = chatState.runId;
  });

  useEffect(() => {
    let lastError: string | undefined;
    return desktopSpeech().onState("bos", (state) => {
      const mine = state.speaking && state.runId !== undefined && state.runId === runIdRef.current;
      if (mine && statusRef.current !== "speaking") {
        // Stamp the moment the turn's speech becomes audible (first clip only).
        if (speakingStartedAtRef.current === null) speakingStartedAtRef.current = Date.now();
        setStatusBoth("speaking");
      } else if (!mine && statusRef.current === "speaking") {
        restoreReadyStatus();
      }
      if (state.error && state.error !== lastError) showError(speechErrorText(state));
      lastError = state.error;
    });
  }, [setStatusBoth, restoreReadyStatus, showError]);

  useEffect(() => {
    const running = chatState.running;
    runningRef.current = running;
    // Run finished — leave the turn's status behind when nothing is being
    // spoken, otherwise a voice session with output off stays on "thinking".
    if (!running && prevRunningRef.current && statusRef.current === "thinking") restoreReadyStatus();
    prevRunningRef.current = running;
  }, [chatState.running, restoreReadyStatus]);

  // ── Cleanup on unmount ──────────────────────────────────────────────────────
  // The teardown MUST be unmount-only. With teardown functions in the dep
  // array, any identity change re-fires the cleanup and kills a live session
  // mid-conversation (this exact bug silenced TTS and deafened the mic).
  // The functions are reached through a ref so the dep array can stay empty.

  const teardownRef = useRef<() => void>(() => {});
  useEffect(() => {
    // Not stopSpeaking: speech belongs to the desktop, and closing a chat
    // window must not silence a reply (061 FR-003).
    teardownRef.current = () => {
      stopSession();
      stopKeySession();
      stopPTT();
    };
  });
  useEffect(() => () => teardownRef.current(), []);

  return {
    status,
    transcript,
    error,
    stream,
    config,
    activationMode: config?.activationMode ?? "button",
    voiceOutput,
    setVoiceOutput,
    isActive,
    startListening,
    stopListening,
    stopSpeaking,
    activate,
    deactivate,
  };
}
