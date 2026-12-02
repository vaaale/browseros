import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { gunzip } from "zlib";

// THE extractor for everything BOS fetches from upstream (S4) — npm tarballs,
// GitHub tag tarballs, release assets. It reads the tar itself instead of
// handing it to the system `tar`, which would create what the archive says:
// a symlink (followed later by skill reads, the templates mount and
// run_command's staging, out of the release into the host), a hardlink to any
// file the BOS user can reach, a device, or a file at `../../x` or `/x`.
//
// What lands is directories and regular files, inside `target`, owned by the
// BOS user, mode 0755 when the archive marked it executable and 0644
// otherwise. Links are NOT created and are returned (`skipped`) so the
// release's report lists them — a git repository may legitimately hold a
// symlink, and refusing the whole tag for it would refuse spec-kit's updates.
// Anything else that is not a file or a directory (a device, a FIFO, an entry
// type this reader does not know), and any entry whose name leaves `target`,
// refuses the archive whole: no legitimate release has one.

const gunzipAsync = promisify(gunzip);

/** A decompressed archive larger than this is refused (a gzip bomb). */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

export class UnsafeArchiveError extends Error {
  constructor(archive: string, entry: string, why: string) {
    super(`${path.basename(archive)}: entry ${JSON.stringify(entry)} ${why} — the archive is refused`);
    this.name = "UnsafeArchiveError";
  }
}

export interface ExtractResult {
  /** Links in the archive that were not created: `name -> target (kind)`. */
  skipped: string[];
}

const BLOCK = 512;

function cString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString("utf8");
}

/** A numeric header field: octal text, or GNU base-256 when its high bit is set. */
function numeric(buf: Buffer, start: number, len: number): number {
  if (buf[start] & 0x80) {
    let n = 0;
    for (let i = start + 1; i < start + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const text = cString(buf, start, len).trim();
  return text ? parseInt(text, 8) : 0;
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === numeric(h, 148, 8);
}

/** The records of a pax extended header: `<len> <key>=<value>\n`. */
function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = parseInt(data.subarray(i, space).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = data.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** `name` resolved inside `target`, or the reason it is not. */
function inside(target: string, name: string): { at: string } | { why: string } {
  if (name.includes("\0")) return { why: "holds a NUL byte" };
  if (path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return { why: "is an absolute path, which leaves the archive's directory" };
  if (name.split(/[\\/]/).includes("..")) return { why: "climbs with `..`, which leaves the archive's directory" };
  const at = path.resolve(target, name);
  const rel = path.relative(target, at);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { why: "leaves the archive's directory" };
  return { at };
}

const LINK_KIND: Record<string, string> = { "1": "hard link", "2": "symbolic link" };
const REFUSED_KIND: Record<string, string> = { "3": "is a character device, not a file", "4": "is a block device, not a file", "6": "is a FIFO, not a file" };

/** Unpack the .tgz `archive` into `target` (created), by the rules above. */
export async function extractTgz(archive: string, target: string): Promise<ExtractResult> {
  const tar = await gunzipAsync(await fs.readFile(archive), { maxOutputLength: MAX_UNPACKED_BYTES });
  await fs.mkdir(target, { recursive: true });
  const root = await fs.realpath(target);
  const skipped: string[] = [];
  const made = new Set<string>([root]);
  const mkdirp = async (dir: string) => {
    if (made.has(dir)) return;
    await fs.mkdir(dir, { recursive: true, mode: 0o755 });
    made.add(dir);
  };

  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const h = tar.subarray(offset, offset + BLOCK);
    if (h.every((b) => b === 0)) break; // the end-of-archive blocks
    if (!checksumOk(h)) throw new UnsafeArchiveError(archive, `at byte ${offset}`, "has a damaged header");
    const type = String.fromCharCode(h[156] || 0x30);
    const size = pax.size !== undefined ? Number(pax.size) : numeric(h, 124, 12);
    const dataStart = offset + BLOCK;
    if (!Number.isSafeInteger(size) || size < 0 || dataStart + size > tar.length) {
      throw new UnsafeArchiveError(archive, cString(h, 0, 100), "declares a size the archive does not hold");
    }
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    // Headers that describe the NEXT entry.
    if (type === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (type === "g") continue; // global pax header — `git archive`'s commit comment
    if (type === "L") {
      longName = cString(data, 0, data.length);
      continue;
    }
    if (type === "K") {
      longLink = cString(data, 0, data.length);
      continue;
    }

    const prefix = h.subarray(257, 262).toString("ascii") === "ustar" ? cString(h, 345, 155) : "";
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${cString(h, 0, 100)}` : cString(h, 0, 100));
    const linkname = pax.linkpath ?? longLink ?? cString(h, 157, 100);
    const mode = numeric(h, 100, 8);
    pax = {};
    longName = longLink = undefined;

    const where = inside(root, name);
    if ("why" in where) throw new UnsafeArchiveError(archive, name, where.why);
    if (LINK_KIND[type]) {
      skipped.push(`${name.replace(/\/+$/, "")} -> ${linkname} (${LINK_KIND[type]})`);
      continue;
    }
    if (REFUSED_KIND[type]) throw new UnsafeArchiveError(archive, name, REFUSED_KIND[type]);
    if (type === "5") {
      await mkdirp(where.at);
      continue;
    }
    // "0", NUL (pre-POSIX) and "7" (contiguous) are regular files.
    if (type !== "0" && type !== "7") throw new UnsafeArchiveError(archive, name, `has entry type ${JSON.stringify(type)}, which BOS does not unpack`);
    if (where.at === root) throw new UnsafeArchiveError(archive, name, "names the archive's directory itself as a file");
    await mkdirp(path.dirname(where.at));
    // Nothing in `root` is a link (none is ever created), so this path is the
    // file it names; a second entry of the same name replaces the first, as tar does.
    await fs.writeFile(where.at, data, { mode: mode & 0o111 ? 0o755 : 0o644 });
    await fs.chmod(where.at, mode & 0o111 ? 0o755 : 0o644);
  }
  return { skipped };
}
