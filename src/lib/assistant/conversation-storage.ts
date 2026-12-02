import "server-only";
import { promises as fs } from "fs";
import * as vfs from "@/os/vfs";
import { writeFileAtomic } from "@/os/atomic-write";
import type { ConversationLocation } from "./conversation-location";

// THE seam between the conversation store and a filesystem (059 §3.2).
//
// The store used to reach `@/os/vfs` directly in six places, which fixed every
// conversation's home to `/Documents/Chats`. An item's conversations live
// outside the VFS — deliberately, so they never appear in the Files app — so
// the destination had to become a choice.
//
// What stays ABOVE this seam, in conversation-store.ts, shared by both
// implementations and copied into neither: the per-conversation write queue,
// the throw-on-damage parse, the sanitize/normalize rules, the active-run
// refusal and every error type. This file knows only how to move bytes.

/** Read a conversation's raw file.
 *
 *  `undefined` means ENOENT and NOTHING else. Every other failure propagates:
 *  the store treats `undefined` as "create a fresh file", so reporting a
 *  damaged or unreadable file as absent would let the next save replace a whole
 *  transcript with one turn (`readConversationFile`'s existing contract, which
 *  this must not widen). */
export async function readConversationRaw(loc: ConversationLocation): Promise<string | undefined> {
  if (loc.kind === "vfs") {
    try {
      return await vfs.readText(loc.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }
  try {
    return await fs.readFile(loc.path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOTDIR: a parent segment is a file. Still "no such conversation".
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** Write a conversation's raw file, creating its directory. Atomic on both
 *  sides: `vfs.writeText` is already atomic for BOS's own, and an item's goes
 *  through `writeFileAtomic` (Constitution V — temp + rename is what makes
 *  DataFS hardlink isolation and crash-safety work). */
export async function writeConversationRaw(loc: ConversationLocation, text: string): Promise<void> {
  if (loc.kind === "vfs") {
    await vfs.mkdir(vfsDirOf(loc.path));
    await vfs.writeText(loc.path, text);
    return;
  }
  // writeFileAtomic creates the directory itself.
  await writeFileAtomic(loc.path, text);
}

/** The VFS directory holding a VFS file. Kept here rather than importing a path
 *  helper, because VFS paths are always posix and must not be run through
 *  node's `path` on a platform where the separator differs. */
function vfsDirOf(filePath: string): string {
  const at = filePath.lastIndexOf("/");
  return at <= 0 ? "/" : filePath.slice(0, at);
}
