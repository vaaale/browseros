// A clone's transcript, written for the user (066 FR-016, C-10; design §12.4
// ADR-13): the recording the user picks is transcribed into "What is said in
// it" — unless they typed into it. Framework-free, so the rule is tested
// without React; Settings → Voice's CloneVoiceDialog drives it.
//
// The field is the user's while it holds text they typed (or the dialog opened
// with). Every pick has a sequence number; only the latest pick's answer is
// used, and typing over a running transcription drops its answer.

export interface AutofillState {
  /** What the field holds. */
  text: string;
  /** The text is the user's own — typed, or what the dialog opened with. */
  mine: boolean;
  /** The pick a transcription is running for, if one is. */
  pending: number | null;
  status: "idle" | "transcribing" | "error";
  /** Why the last transcription failed, in its own words. */
  error?: string;
}

export type AutofillEvent =
  | { type: "typed"; text: string }
  | { type: "picked"; seq: number }
  | { type: "heard"; seq: number; text: string }
  | { type: "failed"; seq: number; message: string }
  | { type: "notConfigured"; seq: number };

/** The field as a dialog opens it: text it opens with is the user's. */
export const initialAutofill = (text = ""): AutofillState => ({ text, mine: text.trim() !== "", pending: null, status: "idle" });

/** Should a pick be transcribed? Never into the user's own text. */
export const shouldTranscribe = (state: AutofillState): boolean => !state.mine;

const settled = (state: AutofillState): AutofillState => {
  const { error: _error, ...rest } = state;
  void _error;
  return { ...rest, pending: null, status: "idle" };
};

export function autofill(state: AutofillState, event: AutofillEvent): AutofillState {
  switch (event.type) {
    case "typed": {
      // Typing wins over a transcription that is still running.
      const mine = event.text.trim() !== "";
      return { ...(state.status === "transcribing" ? settled(state) : state), text: event.text, mine };
    }
    case "picked":
      if (!shouldTranscribe(state)) return state;
      return { ...settled(state), pending: event.seq, status: "transcribing" };
    case "heard":
      if (event.seq !== state.pending) return state;
      return { ...settled(state), text: event.text, mine: false };
    case "failed":
      if (event.seq !== state.pending) return state;
      return { ...state, pending: null, status: "error", error: event.message };
    case "notConfigured":
      if (event.seq !== state.pending) return state;
      return settled(state);
  }
}
