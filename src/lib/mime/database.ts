import "server-only";
import { promises as fs } from "fs";
import path from "path";
import os from "os";
import { parseMagic, type MagicSection } from "./magic";

// 086 ADR-1: the shared-mime-info database — the compiled files
// `update-mime-database` writes — read in-process. BOS keeps no table of types of
// its own: what `.py` is, which types are kinds of text, what a file with no name
// is, all come from here. (The package's XML sources are not read: the compiled
// files are the same data, plain text, and what the desktops themselves read.)
//
//   globs2      weight:mime:glob[:flags]      which names are which type
//   subclasses  child parent                  which types are kinds of which
//   aliases     alias canonical               other names for one type
//   magic       binary                        which content is which type

/** The package a host lacks when this fails. */
const PACKAGE = "shared-mime-info";
const OCTET = "application/octet-stream";
const TEXT = "text/plain";

export class MimeDatabaseMissing extends Error {
  override name = "MimeDatabaseMissing";
}

export interface Glob {
  mime: string;
  weight: number;
  /** The glob as written — its length ranks it (the longest match wins). */
  pattern: string;
  caseSensitive: boolean;
  /** How this glob matches a file name. */
  test: (name: string) => boolean;
}

export interface MimeDatabase {
  dir: string;
  globs: Glob[];
  /** child → its direct parents. */
  parents: Map<string, string[]>;
  /** alias → canonical type. */
  aliases: Map<string, string>;
  magic: MagicSection[];
}

/** The directories to read, in the order freedesktop looks: `BOS_MIME_DIR` (tests,
 *  and a host that keeps its database elsewhere) names exactly one; otherwise the
 *  user's `$XDG_DATA_HOME/mime`, then each `$XDG_DATA_DIRS/mime`. */
export function mimeDirs(): string[] {
  const only = process.env.BOS_MIME_DIR;
  if (only) return [only];
  const home = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  const dirs = (process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return [path.join(home, "mime"), ...dirs.map((d) => path.join(d, "mime"))];
}

async function readIfPresent(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (err) {
    // Absent is the one expected answer: a directory in the lookup path holds no such file.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

/** Every directory's copy of one database file, user's first. At least one must
 *  exist: a database missing a file is refused, never read as an empty one — a
 *  stripped host would otherwise lose content rules or hierarchy without a word. */
async function readKind(dirs: string[], name: string): Promise<Buffer[]> {
  const found: Buffer[] = [];
  for (const dir of dirs) {
    const buf = await readIfPresent(path.join(dir, name));
    if (buf) found.push(buf);
  }
  if (found.length === 0) {
    throw new MimeDatabaseMissing(
      `BOS needs the ${PACKAGE} database (the "${PACKAGE}" package): expected ${dirs.map((d) => path.join(d, name)).join(" or ")}, and found none`,
    );
  }
  return found;
}

function dataLines(buf: Buffer): { text: string; line: number }[] {
  return buf
    .toString("utf8")
    .split("\n")
    .map((text, i) => ({ text: text.trim(), line: i + 1 }))
    .filter((l) => l.text && !l.text.startsWith("#"));
}

function globTest(pattern: string, caseSensitive: boolean): (name: string) => boolean {
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
  if (!/[*?[]/.test(pattern)) {
    const lit = norm(pattern);
    return (name) => norm(name) === lit;
  }
  if (pattern.startsWith("*") && !/[*?[]/.test(pattern.slice(1))) {
    const suffix = norm(pattern.slice(1));
    return (name) => norm(name).endsWith(suffix);
  }
  // Anything else: a shell glob (`*`, `?`, `[a-z]`, `[!x]`), compiled once.
  const re = new RegExp(`^${globSource(pattern)}$`, caseSensitive ? "" : "i");
  return (name) => re.test(name);
}

/** The regular expression source of a shell glob. A `[...]` class passes through
 *  (`[!` negates); a `[` with no closing `]` is a literal. */
function globSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "*") out += ".*";
    else if (c === "?") out += ".";
    else if (c === "[") {
      const close = pattern.indexOf("]", i + 2);
      if (close === -1) out += "\\[";
      else {
        let cls = pattern.slice(i + 1, close);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        out += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else out += /[.+^${}()|\\\]]/.test(c) ? `\\${c}` : c;
  }
  return out;
}

function parseGlobs(bufs: Buffer[], dirs: string[]): Glob[] {
  const out: Glob[] = [];
  bufs.forEach((buf, i) => {
    for (const { text, line } of dataLines(buf)) {
      // weight:mime:glob[:flags] — the glob may itself hold a ":" only in the flags position's absence; split at most 3 times.
      const parts = text.split(":");
      if (parts.length < 3 || !/^\d+$/.test(parts[0]) || !parts[1].includes("/")) {
        throw new Error(`${PACKAGE} database ${path.join(dirs[i] ?? dirs[0], "globs2")} is damaged at line ${line}: "${text}" is not weight:mime:glob`);
      }
      const flags = parts.slice(3).join(":").split(",");
      const caseSensitive = flags.includes("cs");
      out.push({ weight: Number(parts[0]), mime: parts[1].toLowerCase(), pattern: parts[2], caseSensitive, test: globTest(parts[2], caseSensitive) });
    }
  });
  return out;
}

function parsePairs(bufs: Buffer[], file: string, dirs: string[]): [string, string][] {
  const out: [string, string][] = [];
  bufs.forEach((buf, i) => {
    for (const { text, line } of dataLines(buf)) {
      const parts = text.split(/\s+/);
      if (parts.length !== 2 || !parts[0].includes("/") || !parts[1].includes("/")) {
        throw new Error(`${PACKAGE} database ${path.join(dirs[i] ?? dirs[0], file)} is damaged at line ${line}: "${text}" is not two types`);
      }
      out.push([parts[0].toLowerCase(), parts[1].toLowerCase()]);
    }
  });
  return out;
}

/** Read the database in `dir` (or the freedesktop lookup path). */
export async function loadMimeDatabase(dir?: string): Promise<MimeDatabase> {
  const dirs = dir ? [dir] : mimeDirs();
  // In order, not in parallel: when the database is missing, the error names the FIRST
  // file (globs2) every time, instead of whichever read happened to fail first.
  const globBufs = await readKind(dirs, "globs2");
  const subBufs = await readKind(dirs, "subclasses");
  const aliasBufs = await readKind(dirs, "aliases");
  const magicBufs = await readKind(dirs, "magic");
  const parents = new Map<string, string[]>();
  for (const [child, parent] of parsePairs(subBufs, "subclasses", dirs)) parents.set(child, [...(parents.get(child) ?? []), parent]);
  return {
    dir: dirs[0],
    globs: parseGlobs(globBufs, dirs),
    parents,
    aliases: new Map(parsePairs(aliasBufs, "aliases", dirs)),
    magic: magicBufs.flatMap((b) => parseMagic(b)),
  };
}

/** The type an alias names — itself when it is not one. */
export function canonicalMime(db: MimeDatabase, mime: string): string {
  const m = mime.trim().toLowerCase();
  return db.aliases.get(m) ?? m;
}

/** Every type `mime` is a kind of, nearest first: its parents (breadth first),
 *  `text/plain` for a text type that names no parent, and `application/octet-stream`
 *  last — every file is one. */
export function ancestorsOf(db: MimeDatabase, mime: string): string[] {
  const self = canonicalMime(db, mime);
  if (self === OCTET) return [];
  const out: string[] = [];
  const seen = new Set<string>([self]);
  const queue = [self];
  while (queue.length) {
    const cur = queue.shift() as string;
    let direct = (db.parents.get(cur) ?? []).map((p) => canonicalMime(db, p));
    if (direct.length === 0 && cur.startsWith("text/") && cur !== TEXT) direct = [TEXT];
    for (const p of direct) {
      if (seen.has(p) || p === OCTET) continue;
      seen.add(p);
      out.push(p);
      queue.push(p);
    }
  }
  return [...out, OCTET];
}

let cached: { key: string; db: Promise<MimeDatabase> } | null = null;

/** The database for this process, read once. Rejected (and not remembered) when
 *  it cannot be read, so a fixed host is picked up without a restart. */
export function getMimeDatabase(): Promise<MimeDatabase> {
  const key = mimeDirs().join("\0");
  if (cached?.key === key) return cached.db;
  const db: Promise<MimeDatabase> = loadMimeDatabase().catch((err: unknown) => {
    // Not remembered: a host that gets its database is picked up without a restart.
    if (cached?.db === db) cached = null;
    throw err;
  });
  cached = { key, db };
  return db;
}

export function _resetMimeDatabaseForTests(): void {
  cached = null;
}
