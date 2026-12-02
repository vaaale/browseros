// Speech cues — `[[name]]` / `[[name: value]]` written by the agent for the
// voice (spec 054 §3). Framework-free: the agent loop, the voice pipeline and
// tests all use it.
//
// The ONE place cues are separated from text. The agent loop runs every model
// text delta through a CueFilter, so `text_delta`, `content` and everything
// downstream of them are clean by construction — nothing else strips cues,
// and nothing else may. A cue is remembered as a position in the clean text.
//
// Not a cue, ever: anything inside code (a fenced block or an inline span),
// and any `[[` that does not open a well-formed cue — Bash's `[[ -f x ]]`,
// `arr[[0]]`, `[[Page Title]]` stay text.

/** A cue, at the offset in the clean text where it stood. */
export interface SpeechCue {
  at: number;
  name: string;
  value?: string;
}

/** One cue a voice engine understands (054 FR-006). A `delivery` cue sets how
 *  speech is delivered until replaced (an emotion, a style, a speed); a
 *  `positional` cue happens where it stands (a pause, a laugh). A new delivery
 *  cue replaces the active one with the same `group`. */
export interface CueSpec {
  name: string;
  kind: "delivery" | "positional";
  group?: string;
}

/** The cues an engine receives with one segment of speech: the delivery cues
 *  active for all of it, and the positional ones by offset into its text. */
export interface SegmentCues {
  delivery: string[];
  marks: { at: number; name: string }[];
}

/** The segment's cues restricted to a vocabulary — what an engine may see. */
export function cuesInVocabulary(cues: SegmentCues, vocabulary: readonly CueSpec[]): SegmentCues {
  const known = new Set(vocabulary.map((c) => c.name));
  return {
    delivery: cues.delivery.filter((name) => known.has(name)),
    marks: cues.marks.filter((m) => known.has(m.name)),
  };
}

/** The longest cue body held back while waiting for its `]]`; past this the
 *  `[[` was not a cue and is released as text. */
export const MAX_CUE_LENGTH = 4000;

const CUE = /^\[\[([a-z][a-z0-9_-]*)(?::([\s\S]*?))?\]\]/;
/** Text that may still grow into a cue. */
const CUE_PREFIX = /^\[(?:\[(?:[a-z][a-z0-9_-]*(?:\]|:[\s\S]*)?)?)?$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export interface CueChunk {
  text: string;
  cues: SpeechCue[];
}

/**
 * Separates cues from a text that arrives in pieces. `push` returns what can be
 * decided so far; anything that may still turn out to be a cue (or a code
 * fence, or an inline code span) is held back until the next piece. `end`
 * releases the rest — an unclosed cue becomes the text it was.
 */
export class CueFilter {
  private buf = "";
  private length = 0; // clean characters emitted so far = the next cue's offset
  private atLineStart = true;
  private fence: string | null = null; // the opening fence run while inside one
  private inline: string | null = null; // the opening backtick run while inside a span

  push(delta: string): CueChunk {
    this.buf += delta;
    return this.consume(false);
  }

  end(): CueChunk {
    return this.consume(true);
  }

  private consume(final: boolean): CueChunk {
    const out: string[] = [];
    const cues: SpeechCue[] = [];
    const emit = (s: string) => {
      if (!s) return;
      out.push(s);
      this.length += s.length;
      this.atLineStart = s.endsWith("\n");
    };
    let i = 0;
    const buf = this.buf;
    while (i < buf.length) {
      const rest = buf.slice(i);

      if (this.fence) {
        if (this.atLineStart) {
          const run = rest.match(/^ {0,3}(`+|~+)/);
          if (run && run[1]![0] === this.fence[0] && run[1]!.length >= this.fence.length) {
            this.fence = null;
            emit(run[0]);
            i += run[0].length;
            continue;
          }
          // Could still become the closing fence.
          if (!final && /^ {0,3}(`*|~*)$/.test(rest)) break;
        }
        const nl = rest.indexOf("\n");
        const upto = nl === -1 ? rest.length : nl + 1;
        emit(rest.slice(0, upto));
        i += upto;
        continue;
      }

      if (this.inline) {
        const close = rest.indexOf(this.inline);
        const paragraph = rest.indexOf("\n\n");
        if (close !== -1 && (paragraph === -1 || close < paragraph)) {
          emit(rest.slice(0, close + this.inline.length));
          i += close + this.inline.length;
          this.inline = null;
          continue;
        }
        if (paragraph !== -1) {
          // A span cannot cross a blank line: the backticks were literal.
          this.inline = null;
          emit(rest.slice(0, paragraph + 2));
          i += paragraph + 2;
          continue;
        }
        if (!final) break;
        this.inline = null;
        emit(rest);
        i = buf.length;
        continue;
      }

      if (this.atLineStart && (rest[0] === "`" || rest[0] === "~" || rest[0] === " ")) {
        const fence = rest.match(FENCE);
        if (fence) {
          // Wait until the whole run is in, so ``` is not mistaken for `` + `.
          if (!final && fence[0].length === rest.length) break;
          this.fence = fence[1]!;
          emit(fence[0]);
          i += fence[0].length;
          continue;
        }
        if (!final && /^ {0,3}(`{1,2}|~{1,2})?$/.test(rest)) break;
      }

      if (rest[0] === "`") {
        const run = rest.match(/^`+/)![0];
        if (!final && run.length === rest.length) break;
        this.inline = run;
        emit(run);
        i += run.length;
        continue;
      }

      if (rest[0] === "[") {
        const cue = rest.match(CUE);
        if (cue && cue[0].length <= MAX_CUE_LENGTH) {
          const value = cue[2]?.trim();
          cues.push({ at: this.length, name: cue[1]!, ...(value ? { value } : {}) });
          i += cue[0].length;
          continue;
        }
        if (!final && rest.length <= MAX_CUE_LENGTH && CUE_PREFIX.test(rest)) break;
        emit("[");
        i += 1;
        continue;
      }

      // Plain text up to the next character that needs a decision. A newline
      // ends the run, so the next line is seen at its start (fences).
      const next = rest.slice(1).search(/[[`\n]/);
      const upto = rest[0] === "\n" ? 1 : next === -1 ? rest.length : next + 1;
      emit(rest.slice(0, upto));
      i += upto;
    }
    this.buf = buf.slice(i);
    return { text: out.join(""), cues };
  }
}

/** Separate a whole text at once. */
export function separateCues(text: string): { content: string; cues: SpeechCue[] } {
  const filter = new CueFilter();
  const a = filter.push(text);
  const b = filter.end();
  return { content: a.text + b.text, cues: [...a.cues, ...b.cues] };
}

/** The text with its cues back in place, as the agent wrote it — for the
 *  model's own context only. */
export function renderWithCues(content: string, cues: readonly SpeechCue[] | undefined): string {
  if (!cues?.length) return content;
  let out = "";
  let pos = 0;
  for (const cue of [...cues].sort((a, b) => a.at - b.at)) {
    out += content.slice(pos, cue.at) + `[[${cue.name}${cue.value !== undefined ? `: ${cue.value}` : ""}]]`;
    pos = cue.at;
  }
  return out + content.slice(pos);
}
