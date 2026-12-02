import "server-only";
import * as vfs from "@/os/vfs";
import { ancestorsOf, canonicalMime, getMimeDatabase, type MimeDatabase } from "./database";
import { matchMagic } from "./magic";

// 086 ADR-1: what type is this file — by name when the name can say, by content
// when it cannot, `text/plain` for text that matches nothing. The one resolver:
// the Files app's menus, the associations routes and the raw-file route's
// Content-Type all ask it, so they cannot disagree.

const OCTET = "application/octet-stream";
const TEXT = "text/plain";
/** How much of a file the content rules and the text check look at. */
const HEAD_BYTES = 16 * 1024;

export interface ResolvedMime {
  mime: string;
  /** Every type this one is a kind of, nearest first, ending at octet-stream. */
  ancestors: string[];
  /** Decided by the file's name, by its content, or neither (binary, unknown). */
  source: "name" | "content" | "fallback";
}

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const isLiteral = (pattern: string): boolean => !/[*?[]/.test(pattern);

/** The types a file NAME could be: a literal name (`Makefile`) if one matches,
 *  else the longest matching glob (`*.tar.gz` over `*.gz`); among those, the
 *  highest weight. More than one means the name is ambiguous (`.ts`). */
export function candidatesForName(db: MimeDatabase, name: string): string[] {
  const base = baseName(name);
  const hits = db.globs.filter((g) => g.test(base));
  if (hits.length === 0) return [];
  const literal = hits.filter((g) => isLiteral(g.pattern));
  const pool = literal.length ? literal : hits;
  const longest = Math.max(...pool.map((g) => g.pattern.length));
  const top = pool.filter((g) => g.pattern.length === longest);
  const weight = Math.max(...top.map((g) => g.weight));
  return [...new Set(top.filter((g) => g.weight === weight).map((g) => canonicalMime(db, g.mime)))];
}

const isTextType = (db: MimeDatabase, mime: string): boolean => mime === TEXT || ancestorsOf(db, mime).includes(TEXT);

/** Among ambiguous candidates the content could not choose between: a text type
 *  when the content is text (a TypeScript file is wrong for both `.ts` rules but
 *  is text — and a text type is what makes an editor available), otherwise one
 *  that is not; else the first. */
function pick(db: MimeDatabase, candidates: string[], contentIsText: boolean): string {
  return candidates.find((c) => isTextType(db, c) === contentIsText) ?? candidates[0];
}

/** One answer from the name alone, never reading the file — for listings and
 *  serving. Null when no rule knows the name. */
export function mimeForName(db: MimeDatabase, name: string): string | null {
  const c = candidatesForName(db, name);
  return c.length === 0 ? null : c.length === 1 ? c[0] : pick(db, c, true);
}

/** Text is: empty, or no NUL byte and valid UTF-8 (a character cut by the end of
 *  the head is not invalid). */
function looksLikeText(head: Buffer): boolean {
  if (head.length === 0) return true;
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch (err) {
    // The one expected answer: these bytes are not UTF-8, so they are not text.
    if (err instanceof TypeError) return false;
    throw err;
  }
}

export async function resolveMime(db: MimeDatabase, path: string, opts: { readHead: (path: string, n: number) => Promise<Buffer> }): Promise<ResolvedMime> {
  const done = (mime: string, source: ResolvedMime["source"]): ResolvedMime => ({ mime, ancestors: ancestorsOf(db, mime), source });
  const candidates = candidatesForName(db, path);
  if (candidates.length === 1) return done(candidates[0], "name");

  // The name cannot decide: look at the file. A failure to read is the caller's.
  const head = await opts.readHead(path, HEAD_BYTES);
  const byMagic = matchMagic(db.magic, head, candidates.length ? candidates : undefined);
  if (byMagic) return done(canonicalMime(db, byMagic), "content");
  const text = looksLikeText(head);
  if (candidates.length > 1) return done(pick(db, candidates, text), "content");
  return text ? done(TEXT, "content") : done(OCTET, "fallback");
}

/** The first `n` bytes of a VFS file. */
export async function vfsHead(path: string, n: number): Promise<Buffer> {
  const stream = await vfs.readStream(path, { start: 0, end: n - 1 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

/** The type of a VFS file, from the process's database. */
export async function resolveFileMime(path: string): Promise<ResolvedMime> {
  return resolveMime(await getMimeDatabase(), path, { readHead: vfsHead });
}
