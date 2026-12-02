import "server-only";
import { promises as fs, createWriteStream } from "fs";
import { Readable, PassThrough } from "stream";
import path from "path";
import { dataDir, canonicalDataDir } from "./data-dir";
import { writeFileAtomic, tempPathFor } from "./atomic-write";
import type { VfsEntry } from "./types";
import type { FSBackend } from "./fs-types";
import { statDirEntries } from "./fs/dir-entries";
import { resolveMountPath, normalizeMountPrefix } from "./mount-table";
import { CHATS_DIR } from "./chats-dir";
import { pathExists } from "./path-exists";
import { fsErrorAt } from "./fs-error";
import { jailResolveReal } from "./path-jail";
import { logger } from "@/lib/logging";

// Resolved per call, not cached at module load: dataDir()/canonicalDataDir() are
// fixed for the lifetime of a real BOS process, but tests importing this module
// override them (e.g. useTestDataDir()) after import — a frozen constant here
// would silently ignore that override and fall through to the real data dir.
function vfsRoot(): string {
  return path.join(dataDir(), "vfs");
}
// A few VFS subtrees must survive a discarded PREVIEW data clone (live version
// control, specs/005-self-modification), so they are rooted in CANONICAL data
// rather than this version's per-process data dir. Chat conversations are the prime
// case: history written while viewing a preview must not vanish when that preview's
// clone is deleted on Stop. (canonicalDataDir() is the one place that rule is
// stated; outside the Supervisor it is dataDir() and this is a no-op.)
function canonicalVfsRoot(): string {
  return path.join(canonicalDataDir(), "vfs");
}
const CANONICAL_SUBPATHS = [CHATS_DIR.replace(/^\//, "")];

/** The fs root for a cleaned (leading-slash-stripped) POSIX path: canonical data for
 *  the cross-version subtrees above, otherwise this version's own VFS root. */
function rootForClean(clean: string): string {
  for (const sub of CANONICAL_SUBPATHS) {
    if (clean === sub || clean.startsWith(sub + "/")) return canonicalVfsRoot();
  }
  return vfsRoot();
}

/** Resolve a POSIX-style VFS path to its REAL fs location, refusing escapes —
 *  by `..` or through a symbolic link (the one jail, src/os/path-jail.ts).
 *  `entry`: the op acts on the entry itself (remove, a rename's source) and
 *  never follows it, so a planted link can still be deleted. */
function resolveSafe(vfsPath: string, opts: { entry?: boolean } = {}): Promise<string> {
  const clean = path.posix.normalize("/" + (vfsPath || "/")).replace(/^\/+/, "");
  return jailResolveReal(rootForClean(clean), clean, { what: "VFS root", where: "/" + clean, entry: opts.entry });
}

/** Whether a VFS path names the VFS root itself. */
function isVfsRoot(vfsPath: string): boolean {
  return normalizeVfsPath(vfsPath) === "/";
}

/** Normalize any input into a canonical POSIX VFS path beginning with "/". */
export function normalizeVfsPath(vfsPath: string): string {
  return path.posix.normalize("/" + (vfsPath || "/"));
}

/** Run one VFS operation so that a filesystem error it raises names the VFS
 *  path(s) the caller addressed, not the host path behind them (fs-error.ts):
 *  every backend, mounted or not, fails through here. */
async function atVfsPath<T>(paths: readonly string[], op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    throw fsErrorAt(err, paths.map((p) => `'${normalizeVfsPath(p)}'`).join(" -> "));
  }
}

// Mount table (027-vfs-specfs). A registered mount routes a VFS sub-tree to an
// FSBackend; unmounted paths fall through to the default local VFS behaviour
// below (identical to pre-027). Mounts are registered once at server startup.
const mounts: { vfsPrefix: string; backend: FSBackend; branchScoped: boolean }[] = [];

/** Namespaces whose every path needs a feature branch — `/Specs`, `/Projects` —
 *  declared by the layer that owns them, whatever is mounted below them now. */
const branchScopedNamespaces = new Set<string>();

/** Route a VFS sub-tree to a backend. Idempotent per prefix (last wins).
 *
 *  `branchScoped`: the backend answers per feature branch (SpecFS, ProjectFS,
 *  DocsFS), so a caller with no branch scope — an item's plugin, `sdk.vfs` —
 *  may not use it (057 FR-015, S11). A property of the MOUNT, so a
 *  branch-coupled mount added later is refused by being registered as one, not
 *  by someone remembering a list. */
export function registerMount(vfsPrefix: string, backend: FSBackend, opts: { branchScoped?: true } = {}): void {
  const prefix = normalizeMountPrefix(vfsPrefix);
  const entry = { vfsPrefix: prefix, backend, branchScoped: opts.branchScoped === true };
  const existing = mounts.findIndex((m) => m.vfsPrefix === prefix);
  if (existing >= 0) mounts[existing] = entry;
  else mounts.push(entry);
}

/** A namespace every path of which is branch-scoped, mounted or not: a write
 *  to `/Projects/x` with no project there would otherwise land in a local
 *  directory no store reads. */
export function registerBranchScopedNamespace(vfsPrefix: string): void {
  branchScopedNamespaces.add(normalizeMountPrefix(vfsPrefix));
}

/** Every branch-scoped prefix — mounts registered as such, and the declared
 *  namespaces — once the system mounts are in place. */
export async function branchScopedPrefixes(): Promise<string[]> {
  await ensureSpecMount();
  return [...new Set([...branchScopedNamespaces, ...mounts.filter((m) => m.branchScoped).map((m) => m.vfsPrefix)])];
}

/** Remove a mount, so its paths fall back to default VFS behaviour.
 *
 *  Until 045 the table was append-and-replace only — never spliced — because
 *  mounts were registered once at startup and nothing was ever uninstalled.
 *  A method pack mounts its templates at install and must un-mount them at
 *  uninstall (045 FR-012/FR-016); without removal an uninstalled pack's
 *  templates stay resolvable, which reads as "the pack is still installed".
 *
 *  Returns whether a mount was actually removed — an uninstall path that
 *  silently no-ops on an already-absent mount and one that never registered
 *  the mount in the first place are different bugs, and the caller cannot
 *  tell them apart from a void return. Removing an absent prefix is not an
 *  error (uninstall must stay idempotent).
 *
 *  Deliberately NOT in scope: mount lifecycle events and refcounting. Two
 *  packs cannot share a prefix — each mounts under its own pack id. */
export function unregisterMount(vfsPrefix: string): boolean {
  const prefix = normalizeMountPrefix(vfsPrefix);
  const idx = mounts.findIndex((m) => m.vfsPrefix === prefix);
  if (idx < 0) return false;
  mounts.splice(idx, 1);
  return true;
}

/** Resolve a normalized VFS path to a mounted backend + backend-relative path. */
function findMount(norm: string): { backend: FSBackend; rel: string } | null {
  const res = resolveMountPath(norm, mounts.map((m) => m.vfsPrefix));
  if (!res) return null;
  const mount = mounts.find((m) => m.vfsPrefix === res.prefix);
  return mount ? { backend: mount.backend, rel: res.rel } : null;
}

/** A VFS path with no folder on disk behind it: a mount serves it, a mount
 *  lies below it, or it is in a branch-scoped namespace. The local directory
 *  at that path is at most a stub that exists so the folder lists. */
export class NoHostPathError extends Error {
  constructor(readonly vfsPath: string, why: string) {
    super(`${vfsPath} has no folder on disk: ${why}`);
    this.name = "NoHostPathError";
  }
}

/** Why `norm` has no host path, or undefined when it has one. */
function noHostPathReason(norm: string): string | undefined {
  const served = resolveMountPath(norm, mounts.map((m) => m.vfsPrefix));
  if (served) return `it is served by the VFS mount ${served.prefix}`;
  for (const ns of branchScopedNamespaces) {
    if (norm === ns || norm.startsWith(ns + "/")) return `it is in ${ns}, which is served per feature branch`;
  }
  const under = norm === "/" ? "/" : `${norm}/`;
  const below = mounts.map((m) => m.vfsPrefix).filter((prefix) => prefix.startsWith(under));
  if (below.length) return `the VFS mounts ${below.sort().join(", ")} lie below it, and on disk it holds only their stub folders`;
  return undefined;
}

/** The real filesystem path backing a VFS path (refusing escapes, by `..` or
 *  through a symbolic link). Use when a subsystem must operate on VFS-backed
 *  files at the host level — e.g. run_command bind-mounting the VFS workspace
 *  into its sandbox.
 *
 *  A path a mount serves has no such path, and answering the local directory
 *  there handed out a stub: run_command bound `data/vfs/Specs/user-specs`, an
 *  empty folder, instead of the spec store. Refused by name (NoHostPathError). */
export async function hostPath(vfsPath: string): Promise<string> {
  await ensureSpecMount();
  const norm = normalizeVfsPath(vfsPath);
  const why = noHostPathReason(norm);
  if (why) throw new NoHostPathError(norm, why);
  return resolveSafe(vfsPath);
}

// Register the system mounts (Specs/Docs/Methods) exactly once, before any
// VFS op touches them. Dynamic import keeps the low-level VFS free of a static
// dependency on the spec layer (and avoids an import cycle).
let systemMountsReady = false;
async function ensureSpecMount(): Promise<void> {
  if (systemMountsReady) return;
  systemMountsReady = true;
  try {
    const mod = await import("@/lib/specs/spec-mount");
    await mod.ensureSystemMounts();
  } catch (err) {
    // Contained on purpose: the rest of the VFS (Documents, Chats, …) must keep
    // working when the spec layer cannot load, and the next op retries. It is
    // logged with its cause — until it succeeds, /Specs, /Docs, /Methods and
    // /Projects fall through to local stub dirs instead of their stores.
    systemMountsReady = false;
    logger().error("vfs", "could not register the system mounts (Specs/Docs/Methods/Projects)", err);
  }
}

let seeded = false;
async function ensureVfs(): Promise<void> {
  await ensureSpecMount();
  const root = vfsRoot();
  await fs.mkdir(root, { recursive: true });
  // Conversations live in canonical data (CANONICAL_SUBPATHS) so they survive a
  // discarded preview clone — make sure that directory exists even when this version
  // runs on a clone whose own copy we deliberately bypass.
  await fs.mkdir(path.join(canonicalVfsRoot(), "Documents", "Chats"), { recursive: true });
  if (seeded) return;
  seeded = true;
  for (const dir of ["Documents", "Pictures", "Desktop"]) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
  }
  // Mount-point stubs: real directories so "Specs"/"Docs"/"Methods" appear
  // when listing "/" even though reads/writes under them route to the
  // registered backends (SpecFS / DocsFS / ReadonlyFS). /Specs itself is NOT a
  // mount (only /Specs/user-specs and /Specs/bos-system-specs are), so it needs
  // its own stub children too — otherwise listing /Specs falls through to this
  // plain (would-be-empty) directory instead of resolving into either mount.
  // 046: "Methods" replaces "Templates" — /Methods itself is not a mount (only
  // /Methods/<id>/templates is), so like /Specs it needs its own stub to be
  // listable at all.
  for (const dir of ["Specs", "Docs", "Methods", "Specs/user-specs", "Specs/bos-system-specs"]) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
  }
  const welcome = path.join(root, "Documents", "welcome.txt");
  if (!(await pathExists(welcome))) {
    await writeFileAtomic(
      welcome,
      "Welcome to BrowserOS.\n\nThis is your virtual file system. The OS agent can read and write here too.\n",
    );
  }
}

export async function list(vfsPath: string): Promise<VfsEntry[]> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const norm = normalizeVfsPath(vfsPath);
    const m = findMount(norm);
    if (m) {
      const entries = await m.backend.list(m.rel);
      // Present canonical full VFS paths regardless of the backend's own rooting.
      return entries.map((e) => ({ ...e, path: path.posix.join(norm, e.name) }));
    }
    // A mount's ANCESTORS are not themselves mounts and need not exist on disk, so
    // listing one found nothing: `/Methods` looked empty while
    // `/Methods/<pack>/templates` was mounted and readable. Browsing is how an
    // agent finds a mount it was not told about, so the intermediate segments are
    // synthesised from the mount table.
    const synthetic = mountedChildrenOf(norm);
    const real = await resolveSafe(vfsPath);
    const names = await fs.readdir(real).catch((err) => {
      if (synthetic.length) return [] as string[];
      throw err;
    });
    const entries = await statDirEntries(real, names, norm, rootForClean(norm.replace(/^\/+/, "")));
    // Union, de-duplicated — a real directory may also contain mount points.
    const seen = new Set(entries.map((e) => e.name));
    for (const e of synthetic) if (!seen.has(e.name)) entries.push(e);
    return entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
    );
  });
}

/** The immediate child segments of `dir` implied by the mount table.
 *
 *  `/Methods` is not a mount; `/Methods/<pack>/templates` is. Without this the
 *  parent lists as empty (or ENOENT), so an agent browsing for installed methods
 *  finds nothing and reasonably concludes none exist. */
function mountedChildrenOf(dir: string): VfsEntry[] {
  const prefix = dir === "/" ? "/" : `${dir}/`;
  const names = new Set<string>();
  for (const m of mounts) {
    if (m.vfsPrefix === dir || !m.vfsPrefix.startsWith(prefix)) continue;
    const child = m.vfsPrefix.slice(prefix.length).split("/")[0];
    if (child) names.add(child);
  }
  return [...names].map((name) => ({
    name,
    path: path.posix.join(dir, name),
    type: "dir" as const,
    size: 0,
    modified: 0,
  }));
}

export async function stat(vfsPath: string): Promise<VfsEntry> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const norm = normalizeVfsPath(vfsPath);
    const m = findMount(norm);
    if (m) return { ...(await m.backend.stat(m.rel)), path: norm };
    const real = await resolveSafe(vfsPath);
    const st = await fs.stat(real);
    return {
      name: path.posix.basename(norm) || "/",
      path: norm,
      type: st.isDirectory() ? "dir" : "file",
      size: st.size,
      modified: st.mtimeMs,
    };
  });
}

export async function readText(vfsPath: string): Promise<string> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.readText(m.rel);
    return fs.readFile(await resolveSafe(vfsPath), "utf8");
  });
}

export async function readBuffer(vfsPath: string): Promise<Buffer> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.readBuffer(m.rel);
    return fs.readFile(await resolveSafe(vfsPath));
  });
}

export async function writeText(vfsPath: string, content: string): Promise<void> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.writeText(m.rel, content);
    await writeFileAtomic(await resolveSafe(vfsPath), content);
  });
}

export async function writeBuffer(vfsPath: string, data: Buffer): Promise<void> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.writeBuffer(m.rel, data);
    await writeFileAtomic(await resolveSafe(vfsPath), data);
  });
}

/**
 * Stream a file's bytes without buffering the whole thing in memory — for large
 * files (e.g. a WebDAV mount service's GET). `FSBackend` has no streaming
 * surface (027-vfs-specfs never needed one; its stores are small text/config
 * files), so a mounted path (`/Specs`, `/Docs`, `/Methods/**`) falls back to a
 * buffered read wrapped in a one-shot stream — fine for those, which are never
 * huge. The common, large-file case (plain `/Documents`, etc., unmounted) gets
 * a real stream over an open file handle.
 */
export async function readStream(vfsPath: string, range?: ByteRange): Promise<NodeJS.ReadableStream> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) {
      const buf = await m.backend.readBuffer(m.rel);
      return Readable.from(range ? buf.subarray(range.start, range.end + 1) : buf);
    }
    // Opened here, not by the stream: a stream that opens its own file reports
    // a missing one later, as an `error` event naming the host path. A stream
    // over an open handle has no path to name.
    const handle = await fs.open(await resolveSafe(vfsPath), "r");
    return handle.createReadStream(range ? { start: range.start, end: range.end } : undefined);
  });
}

/** Bytes `start` to `end` of a file, both inclusive (an HTTP byte range). */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * A stream to write into, plus `done` — resolve/reject on ACTUAL persistence,
 * separate from the stream's own `finish` event. This matters: for the
 * unmounted case below, `stream`'s `finish` fires once the temp file is fully
 * written, which is BEFORE the atomic rename over the real target — a caller
 * that stopped at `finish` would report success before the write is actually
 * durable at `vfsPath`. Always await `done`, never just `stream`'s `finish`.
 */
export interface VfsWriteStream {
  stream: NodeJS.WritableStream;
  done: Promise<void>;
}

/**
 * Stream bytes INTO a file without buffering the whole thing in memory — for
 * large files (e.g. a WebDAV mount service's PUT). Same mount-fallback
 * reasoning as `readStream`: a mounted path buffers the incoming stream (fine,
 * those stores are never huge) then delegates to the backend's own `writeBuffer`
 * — still the single source of truth for how that backend persists a write.
 * The unmounted case keeps the SAME write-temp-then-rename discipline as
 * `writeFileAtomic`, just spread across a stream instead of one call.
 */
export async function writeStream(vfsPath: string): Promise<VfsWriteStream> {
  await ensureVfs();
  const m = findMount(normalizeVfsPath(vfsPath));
  if (m) {
    const chunks: Buffer[] = [];
    const pass = new PassThrough();
    pass.on("data", (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<void>((resolve, reject) => {
      pass.on("error", reject);
      pass.on("end", () => {
        m.backend.writeBuffer(m.rel, Buffer.concat(chunks)).then(resolve, reject);
      });
    });
    return { stream: pass, done: atVfsPath([vfsPath], () => done) };
  }

  const real = await atVfsPath([vfsPath], () => resolveSafe(vfsPath));
  await atVfsPath([vfsPath], () => fs.mkdir(path.dirname(real), { recursive: true }));
  const tmp = tempPathFor(real);
  const fileStream = createWriteStream(tmp);
  const done = new Promise<void>((resolve, reject) => {
    fileStream.on("error", (err) => {
      reject(err);
      // The write's own failure is what the caller gets; a temp file that
      // could not be removed after it is logged, not lost.
      fs.rm(tmp, { force: true }).catch((rmErr) =>
        logger().warn("vfs", `could not remove the temp file ${tmp} after a failed write`, { error: (rmErr as Error).message }),
      );
    });
    fileStream.on("finish", () => {
      fs.rename(tmp, real).then(resolve, reject);
    });
  });
  return { stream: fileStream, done: atVfsPath([vfsPath], () => done) };
}

export async function mkdir(vfsPath: string): Promise<void> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.mkdir(m.rel);
    await fs.mkdir(await resolveSafe(vfsPath), { recursive: true });
  });
}

export async function remove(vfsPath: string): Promise<void> {
  await ensureVfs();
  return atVfsPath([vfsPath], async () => {
    const m = findMount(normalizeVfsPath(vfsPath));
    if (m) return m.backend.remove(m.rel);
    if (isVfsRoot(vfsPath)) throw new Error("Refusing to remove the VFS root");
    // `fs.rm` removes a link, never its target: the entry is checked, not followed.
    await fs.rm(await resolveSafe(vfsPath, { entry: true }), { recursive: true, force: true });
  });
}

export async function rename(fromPath: string, toPath: string): Promise<void> {
  await ensureVfs();
  return atVfsPath([fromPath, toPath], async () => {
    const fromNorm = normalizeVfsPath(fromPath);
    const toNorm = normalizeVfsPath(toPath);
    const mFrom = findMount(fromNorm);
    const mTo = findMount(toNorm);
    // A rename that crosses the mount boundary (or between two different mounts)
    // is not a simple fs.rename; refuse rather than silently corrupt.
    if (mFrom || mTo) {
      if (!mFrom || !mTo || mFrom.backend !== mTo.backend) {
        throw new Error("Cannot rename across a VFS mount boundary");
      }
      return mFrom.backend.rename(mFrom.rel, mTo.rel);
    }
    const from = await resolveSafe(fromPath, { entry: true });
    const to = await resolveSafe(toPath, { entry: true });
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);
  });
}

// --- collision-safe copy & move (008-files-multiselect-dragdrop) ---------------

/** Split a basename into its base + final extension (ext includes the dot).
 *  "report.pdf" -> { base: "report", ext: ".pdf" }; "archive" -> { base:
 *  "archive", ext: "" }; ".hidden" -> { base: ".hidden", ext: "" }. */
function splitName(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { base: name, ext: "" };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

/** Pick a non-colliding sibling name out of the destination's EXISTING names:
 *  the plain name if it is free, otherwise `base (n).ext` for the first free n.
 *  The single source of truth for collision-safe naming (FR-010) — the local
 *  and the mounted branches of both copy and move funnel through it, so none of
 *  them ever overwrites an existing item. */
function uniqueSiblingAmong(taken: ReadonlySet<string>, base: string, ext: string): string {
  const plain = base + ext;
  if (!taken.has(plain)) return plain;
  for (let n = 1; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
    if (n > 10000) throw new Error(`Could not find a non-colliding name for ${plain}`);
  }
}

/** `uniqueSiblingAmong` over a real directory's listing. */
async function uniqueSiblingInDir(destReal: string, base: string, ext: string): Promise<string> {
  let names: string[] = [];
  try {
    names = await fs.readdir(destReal);
  } catch (err) {
    // A not-yet-created destination has no siblings; anything else is real.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return uniqueSiblingAmong(new Set(names), base, ext);
}

/** `uniqueSiblingAmong` over a MOUNTED destination's listing. A backend has no
 *  `readdir`, but it has `list()`, which is all the name pick needs. A
 *  destination that does not exist yet lists as nothing to collide with —
 *  distinguished from a real failure by `exists()` rather than by swallowing
 *  the error, so a backend that is broken (or refusing) still propagates. */
async function uniqueSiblingInMount(
  backend: FSBackend,
  destRel: string,
  base: string,
  ext: string,
): Promise<string> {
  if (!(await backend.exists(destRel))) return base + ext;
  const entries = await backend.list(destRel);
  return uniqueSiblingAmong(new Set(entries.map((e) => e.name)), base, ext);
}

/** Move a VFS entry into `destFolder`, collision-safe. `to` is the destination
 *  FOLDER (not the final path) — the server picks a non-colliding sibling name
 *  so a move never clobbers an existing item. Returns the resolved destination
 *  path. Cross-mount is refused, consistent with `rename` (R5); a same-mount
 *  move delegates to the backend's `rename` AFTER picking a unique name from
 *  the backend's own listing — `rename(2)` replaces its destination silently,
 *  so without that pick a move into a mounted folder destroyed the file already
 *  sitting there. A retry-on-EEXIST loop guards the TOCTOU window between the
 *  listing and the rename on the local branch (R4). */
export async function move(from: string, destFolder: string): Promise<string> {
  await ensureVfs();
  return atVfsPath([from, destFolder], async () => {
    const fromNorm = normalizeVfsPath(from);
    const destNorm = normalizeVfsPath(destFolder);
    const mFrom = findMount(fromNorm);
    const mDest = findMount(destNorm);
    if (mFrom || mDest) {
      if (!mFrom || !mDest || mFrom.backend !== mDest.backend) {
        throw new Error("Cannot move across a VFS mount boundary");
      }
      const { base, ext } = splitName(path.posix.basename(fromNorm));
      const name = await uniqueSiblingInMount(mDest.backend, mDest.rel, base, ext);
      await mFrom.backend.rename(mFrom.rel, path.posix.join(mDest.rel, name));
      return path.posix.join(destNorm, name);
    }
    if (isVfsRoot(from)) throw new Error("Refusing to move the VFS root");
    const fromReal = await resolveSafe(from, { entry: true });
    const destReal = await resolveSafe(destFolder);
    await fs.mkdir(destReal, { recursive: true });
    const { base, ext } = splitName(path.posix.basename(fromNorm));
    for (let attempt = 0; ; attempt++) {
      const name = await uniqueSiblingInDir(destReal, base, ext);
      const toReal = path.join(destReal, name);
      try {
        await fs.rename(fromReal, toReal);
        return path.posix.join(destNorm, name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt < 5) continue;
        throw err;
      }
    }
  });
}

/** Copy a VFS entry (recursively, bytes-safe) into `destFolder`, collision-safe
 *  — a copy never overwrites an existing item (FR-010). `to` is the destination
 *  FOLDER. Returns the resolved destination path. A recursive copy primitive
 *  exists only on the local backend (`fs.cp`); the mounted stores have no walk
 *  surface, so a copy involving a mount is refused rather than done lossily
 *  (R5, consistent with `rename`'s cross-mount refusal). */
export async function copy(from: string, destFolder: string): Promise<string> {
  await ensureVfs();
  return atVfsPath([from, destFolder], async () => {
    const fromNorm = normalizeVfsPath(from);
    const destNorm = normalizeVfsPath(destFolder);
    const mFrom = findMount(fromNorm);
    const mDest = findMount(destNorm);
    if (mFrom || mDest) {
      throw new Error("Cannot copy into or out of a VFS mount");
    }
    if (isVfsRoot(from)) throw new Error("Refusing to copy the VFS root");
    const fromReal = await resolveSafe(from);
    const destReal = await resolveSafe(destFolder);
    await fs.mkdir(destReal, { recursive: true });
    const { base, ext } = splitName(path.posix.basename(fromNorm));
    for (let attempt = 0; ; attempt++) {
      const name = await uniqueSiblingInDir(destReal, base, ext);
      const toReal = path.join(destReal, name);
      try {
        await fs.cp(fromReal, toReal, { recursive: true });
        return path.posix.join(destNorm, name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt < 5) continue;
        throw err;
      }
    }
  });
}
