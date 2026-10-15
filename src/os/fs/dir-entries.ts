import { promises as fs } from "fs";
import path from "path";
import type { VfsEntry } from "../types";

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
 */
export async function statDirEntries(realDir: string, names: string[], vfsDir: string): Promise<VfsEntry[]> {
  const entries = await Promise.all(
    names.map(async (name): Promise<VfsEntry | null> => {
      let st: Awaited<ReturnType<typeof fs.stat>>;
      try {
        st = await fs.stat(path.join(realDir, name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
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
