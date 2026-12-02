// What of a reply is read aloud — the Speak setting (spec 061 US5, FR-014 – FR-016).
//
//   npm run test:unit -- tests/voice/segments-speak.test.ts
//
// Nothing selected what was spoken: markdown asterisks reached the engine as
// written, and a role-play reply's `*she looks away*` narration was read in the
// same voice as its dialogue. The ONE segmenter now applies
// `VoiceConfig.speak`:
//
//   all           everything, asterisks not read
//   no-asterisks  drop single-*asterisk* narration; **bold** is emphasis, read
//   quoted        only "quoted" (or “curly”) speech
//
// A span never crosses a line break, so an unclosed opener holds back at most
// the rest of its line while streaming — never the whole reply.

import { test, expect } from "@playwright/test";
import { MessageSegmenter, type SpeechSegment } from "../../src/lib/voice/segments";
import { separateCues, type CueSpec } from "../../src/lib/cues/cues";
import type { SpeakMode } from "../../src/lib/voice/types";

const VOCAB: CueSpec[] = [
  { name: "sadness", kind: "delivery", group: "emotion" },
  { name: "whispering", kind: "delivery", group: "style" },
  { name: "laughter", kind: "positional" },
];

function spoken(raw: string, speak: SpeakMode): SpeechSegment[] {
  const { content, cues } = separateCues(raw);
  return new MessageSegmenter(VOCAB, { speak }).update(content, cues, true);
}
const textOf = (segments: SpeechSegment[]) => segments.map((s) => s.text).join(" ");

const REPLY = `*She sets the cup down.* "You came back." *A long pause.* "I didn't think you would."`;

test("quoted: only the quoted speech is read", () => {
  expect(textOf(spoken(REPLY, "quoted"))).toBe("You came back. I didn't think you would.");
});

test("quoted: curly quotes count, and words either side of a dropped gap do not run together", () => {
  expect(textOf(spoken(`“Hello,” she said, “and goodbye.”`, "quoted"))).toBe("Hello, and goodbye.");
});

test("no-asterisks: narration is dropped, the rest is read", () => {
  expect(textOf(spoken(REPLY, "no-asterisks"))).toBe(`"You came back." "I didn't think you would."`);
});

test("no-asterisks: **bold** is emphasis, not narration — read, without its asterisks", () => {
  expect(textOf(spoken("This is **really** important.", "no-asterisks"))).toBe("This is really important.");
});

test("all: everything is read, and an asterisk never is", () => {
  expect(textOf(spoken(REPLY, "all"))).toBe(`She sets the cup down. "You came back." A long pause. "I didn't think you would."`);
  expect(textOf(spoken("Use **bold** here.", "all"))).toBe("Use bold here.");
});

test("a positional cue in dropped text is dropped with it; one in read text stays at its place", () => {
  const segments = spoken(`*She [[laughter]] turns.* "Fine [[laughter]] then."`, "quoted");
  expect(segments).toEqual([{ text: "Fine  then.", cues: { delivery: [], marks: [{ at: 5, name: "laughter" }] } }]);
});

test("a delivery cue begun in dropped text still applies to the read text after it", () => {
  const segments = spoken(`[[sadness]] *She looks away.* "It doesn't matter."`, "quoted");
  expect(segments).toEqual([{ text: "It doesn't matter.", cues: { delivery: ["sadness"], marks: [] } }]);
});

test("streaming: text after an unclosed opener waits until it closes", () => {
  const seg = new MessageSegmenter(VOCAB, { speak: "no-asterisks" });
  expect(textOf(seg.update("Right. Then. *She rea", [], false))).toBe("Right.");
  expect(textOf(seg.update("Right. Then. *She reaches for it.* Done. Now.", [], false))).toBe("Then. Done.");
  expect(textOf(seg.update("Right. Then. *She reaches for it.* Done. Now.", [], true))).toBe("Now.");
});

test("an opener never closed by the line's end is literal, so one stray asterisk cannot silence the reply", () => {
  expect(textOf(spoken("3 * 4 is twelve.\nThat is all.", "no-asterisks"))).toBe("3 4 is twelve. That is all.");
});

test("quoted: an unclosed quote at the end of a final message is read", () => {
  expect(textOf(spoken(`*Nods.* "Wait for me`, "quoted"))).toBe("Wait for me");
});
