// A clone's transcript, written for the user — the rule (spec 066 FR-016,
// C-10; design §12.4 ADR-13).
//
//   npm run test:unit -- tests/voice/transcript-autofill.test.ts
//
// Reported 2026-10-24: in both clone dialogs the user picks a recording and
// then types what is said in it by hand, though BOS can transcribe it. The
// user's decision: fill it unless they have typed into it; "Transcribing…"
// while it runs; another recording re-transcribes a field that holds a
// transcription; a failure is shown and the field stays editable; cloning is
// never blocked. React cannot render in the unit suite, so the rule is a pure
// reducer the dialog drives (CloneVoiceDialog; the e2e covers the render).

import { test, expect } from "@playwright/test";
import { autofill, initialAutofill, shouldTranscribe, type AutofillState } from "../../src/lib/voice/client/transcript-autofill";

const run = (state: AutofillState, ...events: Parameters<typeof autofill>[1][]) => events.reduce(autofill, state);

test("an empty field: a picked recording shows Transcribing…, and what is heard fills it", () => {
  const picked = run(initialAutofill(), { type: "picked", seq: 1 });
  expect(shouldTranscribe(initialAutofill())).toBe(true);
  expect(picked).toMatchObject({ status: "transcribing", pending: 1, text: "" });
  expect(run(picked, { type: "heard", seq: 1, text: "The ferry won't run in this." })).toEqual({ text: "The ferry won't run in this.", mine: false, pending: null, status: "idle" });
});

test("a field the user typed into is theirs: no transcription is asked for, and nothing replaces it", () => {
  const typed = run(initialAutofill(), { type: "typed", text: "My own words." });
  expect(shouldTranscribe(typed)).toBe(false);
  expect(run(typed, { type: "picked", seq: 1 })).toEqual(typed);
});

test("a field the dialog opened with text (the card's transcript) is the user's", () => {
  expect(shouldTranscribe(initialAutofill("Hello from far away."))).toBe(false);
});

test("another recording re-transcribes a field that holds a transcription", () => {
  const first = run(initialAutofill(), { type: "picked", seq: 1 }, { type: "heard", seq: 1, text: "First." });
  expect(shouldTranscribe(first)).toBe(true);
  expect(run(first, { type: "picked", seq: 2 }, { type: "heard", seq: 2, text: "Second." }).text).toBe("Second.");
});

test("typing while it runs wins: the result is dropped, and Transcribing… goes", () => {
  const typedOver = run(initialAutofill(), { type: "picked", seq: 1 }, { type: "typed", text: "Typed." });
  expect(typedOver).toMatchObject({ status: "idle", pending: null, text: "Typed.", mine: true });
  expect(run(typedOver, { type: "heard", seq: 1, text: "Heard." }).text).toBe("Typed.");
});

test("a field the user emptied is no longer theirs — the next recording fills it", () => {
  const emptied = run(initialAutofill(), { type: "typed", text: "x" }, { type: "typed", text: "  " });
  expect(shouldTranscribe(emptied)).toBe(true);
});

test("only the latest pick's answer is used", () => {
  const two = run(initialAutofill(), { type: "picked", seq: 1 }, { type: "picked", seq: 2 });
  const late = run(two, { type: "heard", seq: 1, text: "Stale." });
  expect(late).toMatchObject({ text: "", status: "transcribing", pending: 2 });
  expect(run(late, { type: "failed", seq: 1, message: "stale failure" })).toEqual(late);
  expect(run(late, { type: "heard", seq: 2, text: "Latest." }).text).toBe("Latest.");
});

test("a failure is shown, the text is untouched, and the next pick clears it", () => {
  const failed = run(initialAutofill(), { type: "picked", seq: 1 }, { type: "failed", seq: 1, message: "cannot reach the speech recognition server" });
  expect(failed).toEqual({ text: "", mine: false, pending: null, status: "error", error: "cannot reach the speech recognition server" });
  expect(run(failed, { type: "typed", text: "I typed it." })).toMatchObject({ text: "I typed it.", mine: true });
  expect(run(failed, { type: "picked", seq: 2 })).toEqual({ text: "", mine: false, pending: 2, status: "transcribing" });
});

test("not configured shows nothing", () => {
  expect(run(initialAutofill(), { type: "picked", seq: 1 }, { type: "notConfigured", seq: 1 })).toEqual(initialAutofill());
});
