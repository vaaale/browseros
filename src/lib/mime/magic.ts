import os from "os";

// 086 ADR-1: the `magic` file of shared-mime-info — which CONTENT is which type.
//
//   "MIME-Magic\0\n"
//   [priority:mime]\n                                  one section per type
//   [indent]>offset=<u16 BE length><value>[&<mask>][~<word size>][+<range>]\n
//
// Entries nest by indent: an indented entry must match as well as its parent
// (AND); entries at the same level are alternatives (OR). A section matches when
// any of its top-level entries does (with its children). Highest priority wins.

interface Entry {
  indent: number;
  offset: number;
  value: Buffer;
  mask: Buffer | null;
  /** How many bytes after `offset` the value may start (0: exactly at it). */
  range: number;
  children: Entry[];
}

export interface MagicSection {
  priority: number;
  mime: string;
  entries: Entry[];
}

const HEADER = "MIME-Magic\0\n";

/** Swap each `wordSize` bytes of `b` in place — the value is stored big-endian,
 *  and a word-sized comparison is in the host's byte order (what xdgmime does). */
function swapWords(b: Buffer, wordSize: number): Buffer {
  if (wordSize < 2 || os.endianness() !== "LE") return b;
  const out = Buffer.from(b);
  for (let i = 0; i + wordSize <= out.length; i += wordSize) out.subarray(i, i + wordSize).reverse();
  return out;
}

export function parseMagic(buf: Buffer): MagicSection[] {
  if (buf.subarray(0, HEADER.length).toString("latin1") !== HEADER) {
    throw new Error('the shared-mime-info magic file does not start with "MIME-Magic"');
  }
  const sections: MagicSection[] = [];
  let pos = HEADER.length;
  let section: MagicSection | null = null;
  const stack: Entry[] = []; // the open entry at each indent

  while (pos < buf.length) {
    if (buf[pos] === 0x5b /* [ */) {
      const end = buf.indexOf(0x0a, pos);
      const m = /^\[(\d+):(.+)\]$/.exec(buf.subarray(pos, end).toString("latin1"));
      if (!m) throw new Error(`the shared-mime-info magic file has a bad section header at byte ${pos}`);
      section = { priority: Number(m[1]), mime: m[2].toLowerCase(), entries: [] };
      sections.push(section);
      stack.length = 0;
      pos = end + 1;
      continue;
    }
    if (!section) throw new Error(`the shared-mime-info magic file has an entry before any section, at byte ${pos}`);
    // [indent]>offset=
    const gt = buf.indexOf(0x3e /* > */, pos);
    const eq = buf.indexOf(0x3d /* = */, gt);
    const indentText = buf.subarray(pos, gt).toString("latin1");
    const indent = indentText ? Number(indentText) : 0;
    const offset = Number(buf.subarray(gt + 1, eq).toString("latin1"));
    if (!Number.isInteger(indent) || !Number.isInteger(offset)) throw new Error(`the shared-mime-info magic file has a bad entry at byte ${pos}`);
    const len = buf.readUInt16BE(eq + 1);
    let p = eq + 3;
    let value: Buffer = Buffer.from(buf.subarray(p, p + len));
    p += len;
    let mask: Buffer | null = null;
    let wordSize = 1;
    let range = 0;
    while (buf[p] !== 0x0a) {
      const tag = buf[p];
      p += 1;
      if (tag === 0x26 /* & */) {
        mask = Buffer.from(buf.subarray(p, p + len));
        p += len;
      } else if (tag === 0x7e /* ~ */ || tag === 0x2b /* + */) {
        let q = p;
        while (buf[q] >= 0x30 && buf[q] <= 0x39) q += 1;
        const n = Number(buf.subarray(p, q).toString("latin1"));
        if (tag === 0x7e) wordSize = n;
        else range = n;
        p = q;
      } else {
        throw new Error(`the shared-mime-info magic file has an unknown entry modifier at byte ${p - 1}`);
      }
    }
    pos = p + 1;
    value = swapWords(value, wordSize);
    if (mask) mask = swapWords(mask, wordSize);

    const entry: Entry = { indent, offset, value, mask, range, children: [] };
    if (indent === 0) section.entries.push(entry);
    else {
      const parent = stack[indent - 1];
      if (!parent) throw new Error(`the shared-mime-info magic file has an indented entry with no parent at byte ${pos}`);
      parent.children.push(entry);
    }
    stack[indent] = entry;
    stack.length = indent + 1;
  }
  return sections;
}

function entryMatches(e: Entry, head: Buffer): boolean {
  let found = false;
  for (let start = e.offset; start <= e.offset + e.range && !found; start += 1) {
    if (start + e.value.length > head.length) break;
    found = true;
    for (let i = 0; i < e.value.length; i += 1) {
      const m = e.mask ? e.mask[i] : 0xff;
      if ((head[start + i] & m) !== (e.value[i] & m)) {
        found = false;
        break;
      }
    }
  }
  return found && (e.children.length === 0 || e.children.some((c) => entryMatches(c, head)));
}

/** The type whose content rules `head` satisfies — highest priority first, the
 *  file's order among equals — or null. `only` limits the types considered. */
export function matchMagic(sections: MagicSection[], head: Buffer, only?: string[]): string | null {
  const allowed = only ? new Set(only) : null;
  const ordered = sections.map((s, i) => ({ s, i })).sort((a, b) => b.s.priority - a.s.priority || a.i - b.i);
  for (const { s } of ordered) {
    if (allowed && !allowed.has(s.mime)) continue;
    if (s.entries.some((e) => entryMatches(e, head))) return s.mime;
  }
  return null;
}
