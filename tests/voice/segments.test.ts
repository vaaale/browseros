// A reply is cut into speech segments that keep their delivery (spec 054 §5.1,
// acceptance 6 and 7).
//
//   npm run test:unit -- tests/voice/segments.test.ts
//
// Before 054, useVoice made one TTS request per sentence from the raw text. A
// delivery set once at the start of a reply — `[[amusement]]` — would have
// reached the first sentence only; every later sentence was spoken flat. The
// segmenter carries the message's delivery cues into every segment, starts a
// new segment when the delivery changes, and gives positional cues (a pause, a
// laugh) to the segment they stand in.

import { test, expect } from "@playwright/test";
import { MessageSegmenter, type SpeechSegment } from "../../src/lib/voice/segments";
import { separateCues, type CueSpec } from "../../src/lib/cues/cues";

const HIGGS_LIKE: CueSpec[] = [
  { name: "amusement", kind: "delivery", group: "emotion" },
  { name: "sadness", kind: "delivery", group: "emotion" },
  { name: "whispering", kind: "delivery", group: "style" },
  { name: "laughter", kind: "positional" },
  { name: "sigh", kind: "positional" },
  { name: "long_pause", kind: "positional" },
];

/** The segments of a whole reply, as the agent wrote it. */
function segmentsOf(raw: string, vocabulary: CueSpec[] = HIGGS_LIKE): SpeechSegment[] {
  const { content, cues } = separateCues(raw);
  return new MessageSegmenter(vocabulary).update(content, cues, true);
}

const amused = { delivery: ["amusement"], marks: [] };

test("a delivery cue reaches every segment of the reply, not just the first (AC6)", () => {
  expect(segmentsOf("[[amusement]] That's a fun one. It breaks on Tuesdays.")).toEqual([
    { text: "That's a fun one.", cues: amused },
    { text: "It breaks on Tuesdays.", cues: amused },
  ]);
});

test("a change of delivery starts a new segment carrying only the new one (AC6)", () => {
  expect(segmentsOf("[[amusement]] A one. B two. [[sadness]] C three. D four.")).toEqual([
    { text: "A one.", cues: amused },
    { text: "B two.", cues: amused },
    { text: "C three. D four.", cues: { delivery: ["sadness"], marks: [] } },
  ]);
});

test("delivery cues in different groups combine; [[plain]] clears them all (AC6)", () => {
  expect(segmentsOf("[[amusement]][[whispering]] Psst. Listen. [[plain]] Done now.")).toEqual([
    { text: "Psst.", cues: { delivery: ["amusement", "whispering"], marks: [] } },
    { text: "Listen.", cues: { delivery: ["amusement", "whispering"], marks: [] } },
    { text: "Done now." },
  ]);
});

test("the first segment is one sentence; later ones join up to two", () => {
  expect(segmentsOf("One. Two. Three. Four. Five.").map((s) => s.text)).toEqual(["One.", "Two. Three.", "Four. Five."]);
});

test("a positional cue goes to the segment it stands in, at its offset there", () => {
  expect(segmentsOf("Well then. Ha[[laughter]] ha, that's it.[[long_pause]] Bye.")).toEqual([
    { text: "Well then." },
    { text: "Ha ha, that's it. Bye.", cues: { delivery: [], marks: [{ at: 2, name: "laughter" }, { at: 17, name: "long_pause" }] } },
  ]);
});

test("a cue at the end of a sentence belongs to the next segment (FR-016)", () => {
  expect(segmentsOf("Fine.[[sigh]] Next one.")).toEqual([
    { text: "Fine." },
    { text: "Next one.", cues: { delivery: [], marks: [{ at: 0, name: "sigh" }] } },
  ]);
});

test("a delivery change inside a sentence splits it there", () => {
  expect(segmentsOf("Well [[sadness]]I see.")).toEqual([
    { text: "Well" },
    { text: "I see.", cues: { delivery: ["sadness"], marks: [] } },
  ]);
});

test("cues outside the engine's vocabulary are dropped; no vocabulary means no cues at all (AC7)", () => {
  expect(segmentsOf("[[arousal]] Hi there.[[burping]] Ok.")).toEqual([{ text: "Hi there." }, { text: "Ok." }]);
  expect(segmentsOf("[[amusement]] Hi there. Ok.", [])).toEqual([{ text: "Hi there." }, { text: "Ok." }]);
});

test("while streaming, nothing is spoken before its sentence is complete, and the result matches the whole reply", () => {
  const raw = "[[amusement]] The value is 3.14 today. It rises.[[sigh]] Then it falls. The end";
  const { content, cues } = separateCues(raw);
  const seg = new MessageSegmenter(HIGGS_LIKE);
  const spoken: SpeechSegment[] = [];
  for (let n = 1; n <= content.length; n++) {
    // The cues the stream has reported so far (they arrive before their text).
    spoken.push(...seg.update(content.slice(0, n), cues.filter((c) => c.at <= n), false));
  }
  spoken.push(...seg.update(content, cues, true));
  expect(spoken).toEqual(segmentsOf(raw));
  expect(spoken.map((s) => s.text)).toEqual(["The value is 3.14 today.", "It rises. Then it falls.", "The end"]);
});

test("delivery never carries from one message to the next", () => {
  const first = separateCues("[[sadness]] Bad news.");
  new MessageSegmenter(HIGGS_LIKE).update(first.content, first.cues, true);
  expect(new MessageSegmenter(HIGGS_LIKE).update("Good news.", [], true)).toEqual([{ text: "Good news." }]);
});
