"use client";

// The clone dialog's transcript field, filled from the recording the user
// picks (066 FR-016; design §12.4 ADR-13) — the rule is transcript-autofill.ts;
// this owns the pick sequence and asks BOS's one STT.

import { useCallback, useEffect, useReducer, useRef } from "react";
import { autofill, initialAutofill, shouldTranscribe } from "@/lib/voice/client/transcript-autofill";
import { isSttNotConfigured, transcribeRequest, type ClipRequest } from "@/lib/voice/client/transcribe";

export function useTranscriptAutofill(initial = "") {
  const [state, dispatch] = useReducer(autofill, initial, initialAutofill);
  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  }, [state]);
  const seq = useRef(0);

  const typed = useCallback((text: string) => dispatch({ type: "typed", text }), []);

  /** A recording was picked: transcribe it, unless the field is the user's. */
  const picked = useCallback((clip: ClipRequest) => {
    if (!shouldTranscribe(latest.current)) return;
    const n = ++seq.current;
    dispatch({ type: "picked", seq: n });
    transcribeRequest(clip).then(
      ({ transcript }) => dispatch({ type: "heard", seq: n, text: transcript.trim() }),
      (err: Error) => dispatch(isSttNotConfigured(err) ? { type: "notConfigured", seq: n } : { type: "failed", seq: n, message: err.message }),
    );
  }, []);

  return { state, typed, picked };
}
