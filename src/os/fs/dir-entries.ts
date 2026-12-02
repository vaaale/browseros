import { promises as fs, type Stats } from "fs";
import path from "path";
import type { VfsEntry } from "../types";
import { isAtomicTempName } from "../atomic-write";
import { isWithin, realLocation } from "../path-jail";

/**
 * Stat the names a `readdir` returned into VFS entries — the ONE place both
 * directory listings (the plain VFS path in `vfs.list` and the mounted
 * `LocalFS`) turn names into entries.
 *
 * A name that is gone by the time it is stat'ed is left out: it is no longer in
 * the directory, so it does not belong in the listing. That is the normal case,
 * not a fault — every BOS write is `writeFileAtomic`, which creates a temp file
 * in the target's own directory and renames it away, so a listing that runs
 * alongside any write can read the temp name and then find it gone
 * (tests/os/vfs-list-vanished-entry.test.ts). Only ENOENT means that; every
 * other stat failure is an error and fails the listing.
 *
 * A temp name still present is left out too: it is an atomic write in flight
 * (or one a crash left), BOS's own, never content (`isAtomicTempName`).
 *
 * A symbolic link is described by its target only when that target lies
 * inside `jailRoot` (the jail, src/os/path-jail.ts). A link out of it — one a
 * run_command sandbox planted — is listed as the link itself (its own lstat),
 * so the listing neither reports a host file's size, type or age nor hides the
 * link from the user who wants to delete it. A link to nothing is not listed:
 * like a vanished entry, there is nothing there.
 *
 * The VFS's listings and an item's `sdk.data.list` (bos-plugins/item-data.ts)
 * all come through here.
 */
export async function statDirEntries(realDir: string, names: string[], vfsDir: string, jailRoot: string): Promise<VfsEntry[]> {
  const realRoot = await realLocation(jailRoot);
  const entries = await Promise.all(
    names.filter((name) => !isAtomicTempName(name)).map(async (name): Promise<VfsEntry | null> => {
      const st = await statEntry(path.join(realDir, name), realRoot);
      if (!st) return null;
      return {
        name,
        path: path.posix.join(vfsDir, name),
        type: st.isDirectory() ? "dir" : "file",
        size: st.size,
        modified: st.mtimeMs,
      };
    }),
  );
  return entries.filter((e): e is VfsEntry => e !== null);
}

/** The stats to describe `abs` by — its target's, unless it is a link whose
 *  target is outside `realRoot`, then its own — or null when nothing is there:
 *  the entry is gone (ENOENT), or it is a link to nothing, which has nothing
 *  to describe (and is what a rename leaves a listing looking at). */
async function statEntry(abs: string, realRoot: string): Promise<Stats | null> {
  try {
    const own = await fs.lstat(abs);
    if (!own.isSymbolicLink()) return own;
    if (!isWithin(await fs.realpath(abs), realRoot)) return own;
    return await fs.stat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
