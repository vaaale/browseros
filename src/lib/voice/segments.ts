// Speech segments — one assistant message cut into the pieces useVoice sends to
// the engine (spec 054 §5.1). Framework-free: the browser uses it, tests drive
// it directly.
//
// A segment ends at a sentence boundary. The first segment of a message is one
// sentence, so speech starts soon; later ones join up to two, for better
// intonation. Every segment carries the delivery cues active at its start (an
// emotion set once stays on for the whole reply); a change of delivery starts a
// new segment, even mid-sentence, because an engine applies delivery to its
// whole request. Positional cues (a pause, a laugh) go to the segment they
// stand in, at their offset there; one standing at the end of a sentence
// belongs to the next.
//
// The input is a message's CLEAN content plus its cues (see src/lib/cues) —
// the segmenter never sees `[[`.

import type { CueSpec, SegmentCues, SpeechCue } from "@/lib/cues/cues";
import type { SpeakMode } from "./types";
import { readableView } from "./speak-filter";

/** Core's own cue: ends every active delivery cue. */
export const PLAIN_CUE = "plain";

export interface SpeechSegment {
  text: string;
  /** Absent when the segment has no cue the engine knows. */
  cues?: SegmentCues;
}

interface Unit {
  /** Cues at or after this offset (and before `end`) belong to the unit. */
  from: number;
  /** Where its text starts — `from` with the leading whitespace skipped. */
  textStart: number;
  end: number;
  /** A delivery cue stands at its start: it may not join the unit before it. */
  deliveryChange: boolean;
}

/** End of each sentence's terminal punctuation. While streaming, only one
 *  followed by whitespace counts — "3." may yet become "3.14". */
function sentenceEnds(text: string, from: number, final: boolean): number[] {
  const ends: number[] = [];
  // Closing quotes and brackets belong to the sentence they end: `back."` is
  // one sentence end, not none.
  const re = /[.!?…]+["”’)\]]*(?=\s|$)/g;
  re.lastIndex = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const end = m.index + m[0].length;
    if (end === text.length && !final) break;
    ends.push(end);
  }
  return ends;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

export class MessageSegmenter {
  private readonly kinds: Map<string, CueSpec>;
  /** Offset up to which the message has been handed out as segments. */
  private spokenTo = 0;
  private segmentsOut = 0;

  constructor(vocabulary: readonly CueSpec[], private readonly options: { speak?: SpeakMode } = {}) {
    this.kinds = new Map(vocabulary.map((c) => [c.name, c]));
  }

  /**
   * The segments that became ready since the last call. `text` is the
   * message's clean content so far (it only grows), `cues` every cue reported
   * so far, `final` whether the message is complete.
   */
  update(rawText: string, rawCues: readonly SpeechCue[], final: boolean): SpeechSegment[] {
    // What is read at all (061): the rest of the segmenter sees only that.
    const { text, cues } = readableView(rawText, rawCues, this.options.speak ?? "all", final, (c) => c.name === PLAIN_CUE || this.kinds.get(c.name)?.kind === "delivery");
    const known = cues.filter((c) => this.kinds.has(c.name) || c.name === PLAIN_CUE).sort((a, b) => a.at - b.at);
    const isDelivery = (c: SpeechCue) => c.name === PLAIN_CUE || this.kinds.get(c.name)!.kind === "delivery";
    const units = this.units(text, known.filter(isDelivery), final);

    const out: SpeechSegment[] = [];
    let i = 0;
    while (i < units.length) {
      const first = this.segmentsOut === 0;
      const next = units[i + 1];
      // A later segment waits for a second sentence to join, unless it cannot
      // join (a delivery change) or nothing more is coming.
      const joins = !first && !!next && !next.deliveryChange;
      if (!first && !next && !final) break;
      const group = joins ? [units[i]!, next!] : [units[i]!];
      const segment = this.segment(text, group, known, isDelivery);
      this.spokenTo = group.at(-1)!.end;
      this.segmentsOut++;
      if (segment) out.push(segment);
      i += group.length;
    }
    return out;
  }

  /** The complete units after what has been spoken. */
  private units(text: string, delivery: SpeechCue[], final: boolean): Unit[] {
    const units: Unit[] = [];
    let from = this.spokenTo;
    const ends = sentenceEnds(text, from, final);
    while (from < text.length) {
      const textStart = skipSpace(text, from);
      const deliveryChange = delivery.some((c) => c.at >= from && c.at <= textStart);
      // A delivery cue inside the text ends the unit where it stands.
      const split = delivery.find((c) => c.at > textStart);
      const sentence = ends.find((e) => e > textStart);
      let end: number | undefined;
      if (split && (sentence === undefined || split.at < sentence)) end = split.at;
      else if (sentence !== undefined) end = sentence;
      else if (final) end = text.length;
      if (end === undefined) break;
      units.push({ from, textStart, end, deliveryChange });
      from = end;
    }
    return units;
  }

  private segment(text: string, group: Unit[], cues: SpeechCue[], isDelivery: (c: SpeechCue) => boolean): SpeechSegment | null {
    const start = group[0]!.textStart;
    const from = group[0]!.from;
    const end = group.at(-1)!.end;
    const body = text.slice(start, end).trimEnd();
    if (!body) return null;

    // Delivery active at the segment's start: every delivery cue up to it, in
    // order, one per group; [[plain]] clears them all.
    const active = new Map<string, string>();
    for (const c of cues) {
      if (c.at > start) break;
      if (!isDelivery(c)) continue;
      if (c.name === PLAIN_CUE) active.clear();
      else active.set(this.kinds.get(c.name)!.group ?? `:${c.name}`, c.name);
    }
    const marks = cues
      .filter((c) => !isDelivery(c) && c.at >= from && c.at < end)
      .map((c) => ({ at: Math.min(body.length, Math.max(0, c.at - start)), name: c.name }));
    const delivery = [...active.values()];
    return delivery.length || marks.length ? { text: body, cues: { delivery, marks } } : { text: body };
  }
}
