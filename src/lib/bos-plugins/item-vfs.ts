import "server-only";
import type { VfsEntry } from "@/os/types";
import * as vfs from "@/os/vfs";
import { CHATS_DIR } from "@/os/chats-dir";

// `sdk.vfs` — an item's plugin reaches the user's files (057 FR-015, design
// §3.8). The VFS module's own functions, not a second implementation, with two
// kinds of path refused:
//
//  - CHATS_DIR: conversations are written by their store only;
//  - every branch-scoped prefix (vfs.branchScopedPrefixes(): /Specs, /Projects,
//    /Docs, and any mount registered as branch-scoped): it answers per feature
//    branch, and a plugin call has none.
//
// A remove, and a rename's source, are also refused when the path CONTAINS a
// refused one: `remove("/Documents")` is `fs.rm(<vfs>/Documents, {recursive})`,
// Chats included, and `rename("/Documents", …)` would move it (M4).

export interface ItemVfs {
  list(p: string): Promise<VfsEntry[]>;
  stat(p: string): Promise<VfsEntry>;
  readText(p: string): Promise<string>;
  readBuffer(p: string): Promise<Uint8Array>;
  writeText(p: string, s: string): Promise<void>;
  writeBuffer(p: string, b: Uint8Array): Promise<void>;
  mkdir(p: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(p: string): Promise<void>;
}

const under = (p: string, entry: string) => p === entry || p.startsWith(`${entry}/`);
const contains = (p: string, entry: string) => p === "/" || entry.startsWith(`${p}/`);

async function refusedEntries(): Promise<{ entry: string; why: string }[]> {
  return [
    { entry: CHATS_DIR, why: "is written by the conversation store only" },
    ...(await vfs.branchScopedPrefixes()).map((entry) => ({
      entry,
      why: "answers per feature branch, which a plugin call does not have",
    })),
  ];
}

/** Refuse a path a plugin may not use. `destructive`: a remove, or a rename's
 *  source — refused also when it contains a refused entry. Returns the
 *  normalised path. */
export async function assertPluginVfsPath(itemId: string, verb: string, p: string, opts: { destructive?: boolean } = {}): Promise<string> {
  const norm = vfs.normalizeVfsPath(p);
  for (const { entry, why } of await refusedEntries()) {
    if (under(norm, entry)) throw new Error(`plugin "${itemId}" may not ${verb} ${norm}: ${entry} ${why}`);
    if (opts.destructive && contains(norm, entry)) {
      throw new Error(`plugin "${itemId}" may not ${verb} ${norm}: it contains ${entry}, which ${why}`);
    }
  }
  return norm;
}

export function makeItemVfs(itemId: string): ItemVfs {
  const path = (verb: string, p: string, opts?: { destructive?: boolean }) => assertPluginVfsPath(itemId, verb, p, opts);
  return {
    list: async (p) => vfs.list(await path("list", p)),
    stat: async (p) => vfs.stat(await path("stat", p)),
    readText: async (p) => vfs.readText(await path("read", p)),
    readBuffer: async (p) => vfs.readBuffer(await path("read", p)),
    writeText: async (p, s) => vfs.writeText(await path("write", p), s),
    writeBuffer: async (p, b) => vfs.writeBuffer(await path("write", p), Buffer.from(b.buffer, b.byteOffset, b.byteLength)),
    mkdir: async (p) => vfs.mkdir(await path("create", p)),
    rename: async (from, to) => {
      const source = await path("rename", from, { destructive: true });
      const target = vfs.normalizeVfsPath(to);
      for (const { entry, why } of await refusedEntries()) {
        if (under(target, entry)) throw new Error(`plugin "${itemId}" may not rename ${source} to ${target}: ${entry} ${why}`);
      }
      return vfs.rename(source, target);
    },
    remove: async (p) => vfs.remove(await path("remove", p, { destructive: true })),
  };
}
