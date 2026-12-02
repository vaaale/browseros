import "server-only";
import { promises as fs, type Dirent } from "fs";
import path from "path";
import { searchTerms, lineMatchesTerms } from "./text-search";
import { canonicalDataDir, dataClonesDir, dataDir } from "@/os/data-dir";
import { isWithin, jailResolveReal, PathEscapeError, realLocation } from "@/os/path-jail";

// Read-only view of BOS's own source for the `bos_source_*` tools and
// /api/dev/source. Unlike the VFS (sandboxed to data/vfs), this reads the
// actual BrowserOS checkout. It is deliberately fenced:
//   - every path is jailed to the repo root by the one jail
//     (src/os/path-jail.ts): by text AND by real location, so a symbolic link
//     in the checkout cannot lead out of it;
//   - the data directory is refused — dataDir(), the canonical data dir and the
//     data clones all sit inside the checkout by default, and they hold the
//     user's secrets, tokens and conversations, which are not source;
//   - VCS, deps, build output and `.env*` are refused by name.
// It writes nothing: source changes go through the Developer agent on a
// feature branch.

const ROOT = process.cwd();

const READ_DENY: RegExp[] = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.next(\/|$)/,
  /(^|\/)\.env(\.[^/]+)?$/,
];

const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_RESULTS = 200;
const SEARCH_SKIP_DIRS = new Set([".git", "node_modules", ".next", "data"]);
const SEARCH_TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".md", ".mdx", ".txt", ".html", ".yml", ".yaml",
]);

function toRel(p: string): string {
  // Accept absolute repo paths or repo-relative paths; normalize to relative.
  let rel = p.trim();
  if (path.isAbsolute(rel)) rel = path.relative(ROOT, rel);
  rel = path.posix.normalize(rel.replace(/\\/g, "/")).replace(/^\/+/, "");
  return rel;
}

/** The repository and its data directories, as real locations — resolved per
 *  call (a test, or a preview, sets the data dir after this module loads). */
async function fences(): Promise<{ realRoot: string; data: string[] }> {
  const realRoot = await realLocation(ROOT);
  const data = await Promise.all(
    [dataDir(), canonicalDataDir(), dataClonesDir(), path.join(ROOT, "data")].map((d) => fenceLocation(path.resolve(d))),
  );
  return { realRoot, data };
}

/** A data directory's real location — or, when it is a link to nothing, its
 *  own path: nothing can be read through it then, and every other read must
 *  still work. */
async function fenceLocation(dir: string): Promise<string> {
  try {
    return await realLocation(dir);
  } catch (err) {
    if (err instanceof PathEscapeError) return dir;
    throw err;
  }
}

/** Why the real location `real` may not be read, or undefined when it may. */
function refusal(real: string, f: { realRoot: string; data: string[] }): string | undefined {
  if (f.data.some((d) => isWithin(real, d))) return "it is in BOS's data directory, which is not source";
  const relReal = path.relative(f.realRoot, real).split(path.sep).join("/");
  if (READ_DENY.some((re) => re.test(relReal))) return "it is a protected path";
  return undefined;
}

async function resolveInRepo(p: string): Promise<{ rel: string; abs: string; fence: { realRoot: string; data: string[] } }> {
  const rel = toRel(p);
  if (READ_DENY.some((re) => re.test(rel))) {
    throw new Error(`Reading "${rel}" is not allowed (protected path).`);
  }
  const abs = await jailResolveReal(ROOT, rel, { what: "repo root", where: p });
  const fence = await fences();
  const why = refusal(abs, fence);
  if (why) throw new Error(`Reading "${rel}" is not allowed: ${why}.`);
  return { rel, abs, fence };
}

/** Whether a directory entry may be shown or read: not a protected name, and
 *  — wherever it really is — inside the repository and outside its data. */
async function entryAllowed(absDir: string, d: Dirent, fence: { realRoot: string; data: string[] }): Promise<boolean> {
  const abs = path.join(absDir, d.name);
  if (!d.isSymbolicLink()) return !refusal(abs, fence);
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (err) {
    // A link to nothing has nothing to show.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  return isWithin(real, fence.realRoot) && !refusal(real, fence);
}

export interface RepoEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
}

export async function listDir(p = "."): Promise<RepoEntry[]> {
  const { rel, abs, fence } = await resolveInRepo(p || ".");
  const names = await fs.readdir(abs, { withFileTypes: true });
  const out: RepoEntry[] = [];
  for (const d of names) {
    const childRel = path.posix.join(rel, d.name);
    if (READ_DENY.some((re) => re.test(childRel))) continue;
    if (!(await entryAllowed(abs, d, fence))) continue;
    let size = 0;
    if (d.isFile()) {
      try {
        size = (await fs.stat(path.join(abs, d.name))).size;
      } catch (err) {
        // Gone since the readdir: not in the directory any more. Any other
        // failure is one — a size of 0 would claim an empty file.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
    }
    out.push({ name: d.name, path: childRel, type: d.isDirectory() ? "dir" : "file", size });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

export async function readFile(p: string): Promise<string> {
  const { abs } = await resolveInRepo(p);
  const buf = await fs.readFile(abs);
  if (buf.byteLength > MAX_READ_BYTES) {
    return buf.subarray(0, MAX_READ_BYTES).toString("utf8") + `\n…[truncated at ${MAX_READ_BYTES} bytes]`;
  }
  return buf.toString("utf8");
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

export async function search(query: string, opts?: { dir?: string; caseSensitive?: boolean }): Promise<SearchHit[]> {
  if (!query) return [];
  const start = await resolveInRepo(opts?.dir || "src");
  const terms = searchTerms(query, opts?.caseSensitive);
  if (!terms.length) return [];
  const hits: SearchHit[] = [];

  async function walk(absDir: string, relDir: string): Promise<void> {
    if (hits.length >= MAX_SEARCH_RESULTS) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      // Removed while the search walked; a directory it cannot read is an
      // error — skipping it would report "no match" for files never looked at.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const e of entries) {
      if (hits.length >= MAX_SEARCH_RESULTS) return;
      if (e.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        if (!(await entryAllowed(absDir, e, start.fence))) continue;
        await walk(path.join(absDir, e.name), path.posix.join(relDir, e.name));
      } else if (SEARCH_TEXT_EXT.has(path.extname(e.name))) {
        if (!(await entryAllowed(absDir, e, start.fence))) continue;
        const relFile = path.posix.join(relDir, e.name);
        let content: string;
        try {
          content = await fs.readFile(path.join(absDir, e.name), "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // removed while the search walked
          throw err;
        }
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lineMatchesTerms(lines[i], terms, opts?.caseSensitive)) {
            hits.push({ path: relFile, line: i + 1, text: lines[i].trim().slice(0, 200) });
            if (hits.length >= MAX_SEARCH_RESULTS) return;
          }
        }
      }
    }
  }

  await walk(start.abs, start.rel);
  return hits;
}
