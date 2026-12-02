import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { randomBytes } from "crypto";

/** A unique temp path in the SAME directory as `filePath`, for a same-filesystem
 *  rename. Shared by `writeFileAtomic` and any other atomic-write helper (e.g.
 *  `vfs.ts`'s streaming write) so the naming convention lives in exactly one
 *  place. Unique per process+call so concurrent writers never collide. */
export function tempPathFor(filePath: string): string {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
}

/** Whether a directory entry's name is one of `tempPathFor`'s — an atomic
 *  write in flight (or one a crash left behind), never content. Beside the
 *  naming so the two cannot drift. */
export function isAtomicTempName(name: string): boolean {
  return /^\..+\.\d+\.[0-9a-f]{12}\.tmp$/.test(name);
}

// Crash-safe write: write to a temp file in the SAME directory, flush to disk,
// then rename over the target (atomic on a single filesystem). This is the
// write discipline required by the hardlink clone backend
// (specs/006-data-isolation/spec.md §6) and good hygiene for every store.
// `mode`: the file's permissions from its first byte — the temp file is
// created with them and the rename keeps them — so a secret is never readable
// by others, not even between a write and a chmod.
export async function writeFileAtomic(filePath: string, data: string | Uint8Array, opts: { mode?: number } = {}): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = tempPathFor(filePath);
  try {
    const handle = await fs.open(tmp, "w", opts.mode);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, filePath);
  } catch (err) {
    // `force` answers "absent" quietly, so a cleanup failure here is real — a
    // temp file left behind. The write's own error stays the one thrown, with
    // its code (callers branch on it), and names the leftover.
    try {
      await fs.rm(tmp, { force: true });
    } catch (rmErr) {
      if (err instanceof Error) err.message += `; and its temp file ${tmp} could not be removed: ${(rmErr as Error).message}`;
    }
    throw err;
  }
}
