// The path jail: the ONE policy every directory-rooted filesystem in BOS uses
// to keep a caller-supplied path inside its root — the VFS (vfs.ts), every
// `LocalFS` mount (SpecFS, ProjectFS, DocsFS, method overlays), Build Studio's
// spec-fs (src/lib/dev/spec-fs.ts) and the `bos_source_*` repo jail
// (src/lib/dev/repo-fs.ts).
//
// Two steps, and the second is the one that matters:
//   1. `jailResolve` — the TEXT of the path, normalised, must stay under the
//      root (no `..` climb). Pure, no fs.
//   2. `jailResolveReal` — the REAL location must stay under the root's real
//      location. A path's text says nothing about where it lands once the
//      filesystem follows a symbolic link, and a run_command sandbox can plant
//      one in any folder it has mounted (`ln -s /home/<user> /workspace/x`).
//      Step 1 alone served host files through such a link.

import { promises as fs } from "fs";
import path from "path";

/** The jail refused a path: it leaves its root, by its text or by a link. */
export class PathEscapeError extends Error {
  /** `where`: the path as the CALLER addressed it, in its own namespace —
   *  never the host path behind it (design-heuristics, "The VFS is not the
   *  source tree"). */
  constructor(what: string, how?: string, where?: string) {
    super(`Path escapes the ${what}${how ? ` ${how}` : ""}${where ? `: ${where}` : ""}`);
    this.name = "PathEscapeError";
  }
}

/**
 * Resolve `relPath` under `root` by its text, refusing a `..` climb out.
 * Not enough on its own for anything an fs call will follow — use
 * `jailResolveReal`.
 * @throws PathEscapeError if the resolved path is outside `root`.
 */
export function jailResolve(root: string, relPath: string, what = "filesystem root", where?: string): string {
  const clean = path.posix.normalize("/" + (relPath || "/")).replace(/^\/+/, "");
  const abs = path.resolve(root, clean);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new PathEscapeError(what, undefined, where);
  }
  return abs;
}

/** Whether absolute path `p` is `root` or lies below it — judged on the paths
 *  as given, so a caller that must judge where a path REALLY leads passes both
 *  through `realpath` first. */
export function isPathInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Where `abs` really is: the real path (every symlink resolved) of its deepest
 * existing ancestor, with the not-yet-existing rest appended — a segment that
 * does not exist cannot be a link. A link that resolves to nothing (dangling)
 * has no real location: writing "through" it would create its target wherever
 * that is, so it is refused rather than treated as absent.
 * @throws PathEscapeError for a dangling link on the way.
 */
export async function realLocation(abs: string, what = "filesystem root", where?: string): Promise<string> {
  const rest: string[] = [];
  let p = path.resolve(abs);
  for (;;) {
    try {
      const real = await fs.realpath(p);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Nothing at `p` (ENOENT), or a file where a directory should be (ENOTDIR)
      // — unless `p` is itself a link to nothing.
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      if (await isDanglingLink(p)) throw new PathEscapeError(what, "through a symbolic link that points nowhere", where);
      const parent = path.dirname(p);
      if (parent === p) return abs;
      rest.push(path.basename(p));
      p = parent;
    }
  }
}

async function isDanglingLink(p: string): Promise<boolean> {
  try {
    return (await fs.lstat(p)).isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

export interface JailOptions {
  /** How the root is named in a refusal ("VFS root", "repo root"). */
  what?: string;
  /** The path as the caller addressed it, named in a refusal. */
  where?: string;
  /** The operation acts on the ENTRY at the path — removes or renames it —
   *  and never follows it, so only its parent's real location is checked.
   *  A planted link can then be deleted (or moved) like any other entry. */
  entry?: boolean;
}

/**
 * Resolve `relPath` under `root` and return its REAL location, refusing
 * anything — by its text or through a symbolic link — whose real location is
 * outside the root's real location. The returned path is the one to hand to
 * the fs call, so the call does not re-walk a link the check already resolved.
 * (A process that swaps a directory for a link between this check and the fs
 * call is not covered: Node offers no `openat2(RESOLVE_BENEATH)`.)
 * @throws PathEscapeError
 */
export async function jailResolveReal(root: string, relPath: string, opts: JailOptions = {}): Promise<string> {
  const { what = "filesystem root", where } = opts;
  const abs = jailResolve(root, relPath, what, where);
  const realRoot = await realLocation(root, what, where);
  const real =
    opts.entry && abs !== root
      ? path.join(await realLocation(path.dirname(abs), what, where), path.basename(abs))
      : await realLocation(abs, what, where);
  if (!isWithin(real, realRoot)) throw new PathEscapeError(what, "through a symbolic link", where);
  return real;
}

/** Whether `real` (a real location) is `root` or inside it. Both must already
 *  be real locations (`realLocation`). */
export function isWithin(real: string, root: string): boolean {
  return isPathInside(root, real);
}

/** Whether the symbolic link at `abs` resolves to somewhere inside `realRoot`
 *  (a real location) — false for a link to nothing. For a walk that meets a
 *  link entry (a listing, a search) and must not describe or read through one
 *  that leaves its root. */
export async function linkResolvesWithin(abs: string, realRoot: string): Promise<boolean> {
  try {
    return isWithin(await fs.realpath(abs), realRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
