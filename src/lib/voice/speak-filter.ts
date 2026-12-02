// What of a message is read aloud — VoiceConfig.speak (spec 061 FR-014, FR-015).
// Framework-free; the segmenter applies it before cutting segments, so every
// speaker of BOS reads the same thing.
//
//   all           everything; asterisks are never read
//   no-asterisks  drop single-*asterisk* narration; **double** is emphasis, read
//   quoted        only "quoted" or “curly-quoted” speech
//
// The result only ever GROWS as the message streams — the segmenter's cursor
// depends on it. A decision is made only when it cannot change: an opener whose
// span is still open, or a run of asterisks at the very end of the text (it
// may yet become `**`), is held back until the text settles. A span never
// crosses a line break, so a stray asterisk holds back at most the rest of its
// line, and once the line ends it is literal.

import type { SpeechCue } from "@/lib/cues/cues";
import type { SpeakMode } from "./types";

export interface ReadableView {
  text: string;
  /** The cues, at their offsets in `text`. A positional cue that stood inside
   *  dropped text is gone; a delivery cue always stays, so one that began in
   *  dropped text still applies to what is read after it. */
  cues: SpeechCue[];
}

export function readableView(
  text: string,
  cues: readonly SpeechCue[],
  mode: SpeakMode,
  final: boolean,
  isDelivery: (cue: SpeechCue) => boolean,
): ReadableView {
  const { keep, limit } = mode === "quoted" ? quotedSpans(text) : asteriskSpans(text, mode, final);

  // Concatenate what is kept. Across a dropped gap, words must not run
  // together, and whitespace either side of it collapses to one.
  let out = "";
  const before: number[] = new Array(limit + 1);
  let gap = false;
  for (let i = 0; i < limit; i++) {
    before[i] = out.length;
    if (!keep[i]) {
      gap = true;
      continue;
    }
    const c = text[i]!;
    if (gap) {
      const blank = /\s/.test(c);
      const endsBlank = out === "" || /\s$/.test(out);
      if (blank && endsBlank) continue;
      if (!blank && !endsBlank) out += " ";
      gap = false;
    }
    out += c;
  }
  before[limit] = out.length;

  const inDropped = (at: number) => at > 0 && at < limit && !keep[at - 1] && !keep[at];
  const mapped = cues
    .filter((c) => c.at <= limit)
    .filter((c) => isDelivery(c) || !inDropped(c.at))
    .map((c) => ({ ...c, at: Math.min(before[Math.min(c.at, limit)]!, out.length) }));
  return { text: out, cues: mapped };
}

interface Spans {
  keep: boolean[];
  /** Characters at and after this are not decided yet. */
  limit: number;
}

function asteriskSpans(text: string, mode: SpeakMode, final: boolean): Spans {
  const keep = Array.from(text, (c) => c !== "*");
  let limit = text.length;
  if (mode === "all") return { keep, limit };

  let lineStart = 0;
  while (lineStart <= text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const complete = nl !== -1 || final;
    // Runs of asterisks in this line: a single one delimits narration.
    const singles: number[] = [];
    for (let i = lineStart; i < lineEnd; ) {
      if (text[i] !== "*") {
        i++;
        continue;
      }
      let j = i;
      while (j < lineEnd && text[j] === "*") j++;
      if (j === text.length && !complete) {
        // A run touching the end of a streaming text may still grow.
        limit = Math.min(limit, i);
        break;
      }
      if (j - i === 1) singles.push(i);
      i = j;
    }
    for (let k = 0; k + 1 < singles.length; k += 2) {
      for (let i = singles[k]!; i <= singles[k + 1]!; i++) keep[i] = false;
    }
    if (singles.length % 2 === 1 && !complete) limit = Math.min(limit, singles.at(-1)!);
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return { keep, limit };
}

function quotedSpans(text: string): Spans {
  const keep: boolean[] = new Array(text.length).fill(false);
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") inside = false;
    else if (c === "“") inside = true;
    else if (c === "”") inside = false;
    else if (c === '"') inside = !inside;
    else if (inside && c !== "*") keep[i] = true;
  }
  return { keep, limit: text.length };
}
