// What one assistant message's speech came to (spec 061 FR-007). Framework-free:
// the server decides settlements, the desktop's speech controller reports them,
// and items observe them through the `onSpeechSettled` hook point.

export type SpeechOutcome = "spoken" | "stopped" | "failed" | "not-spoken";

export const SPEECH_OUTCOMES: readonly SpeechOutcome[] = ["spoken", "stopped", "failed", "not-spoken"];

export interface SpeechSettlement {
  messageId: string;
  outcome: SpeechOutcome;
  /** Why it failed, or why it stopped when the user did not stop it. */
  error?: string;
}
