import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { canonicalDataDir } from "@/os/data-dir";
import { isSafeItemId } from "@/os/item-id";
import { readJsonFile } from "@/os/json-file";
import { writeFileAtomic } from "@/os/atomic-write";
import { statDirEntries } from "@/os/fs/dir-entries";
import { pathExists } from "@/os/path-exists";
import { enqueuePerKey } from "@/lib/agent/write-queue";

// An item's own data directory — `sdk.data` (057 FR-013, FR-014; design §3.7).
//
// `<canonical data>/app-data/<itemId>/`: in CANONICAL data, so it survives a
// discarded preview the way conversations do (a preview's own data dir is a
// throwaway clone), and never inside the item, which is a git checkout that may
// be read-only. Not removed by uninstall; removed by an uninstall the user asks
// to delete data with.
//
// The binding is a contract, not a sandbox: a plugin is in-process code with
// Node's full access. The refusals keep the single-writer invariants of what
// BOS's own stores write here, and stop mistakes:
//   - `conversations/` belongs to the conversation store (059);
//   - `storage.json` belongs to the app `storage` capability (FR-013a).
// A destructive call is also refused when its target CONTAINS one of them
// (M4): `remove("")`, `remove(".")` and `remove("a/..")` all resolve to the
// directory itself.

export interface ItemDataEntry {
  name: string;
  type: "file" | "dir";
  size: number;
  mtimeMs: number;
}

export interface ItemData {
  readonly dir: string;
  /** undefined only when the file is absent; a damaged one throws naming it. */
  readJson(rel: string): Promise<unknown | undefined>;
  writeJson(rel: string, value: unknown): Promise<void>;
  /** undefined only when the file is absent. */
  readFile(rel: string): Promise<Uint8Array | undefined>;
  writeFile(rel: string, bytes: Uint8Array | string): Promise<void>;
  list(rel?: string): Promise<ItemDataEntry[]>;
  exists(rel: string): Promise<boolean>;
  remove(rel: string): Promise<void>;
}

/** The subdirectory of an item's data directory that belongs to the
 *  CONVERSATION STORE (059). One string with two users: `ITEM_DATA_RESERVED`
 *  refuses it to `sdk.data`, and `conversation-location.ts` resolves paths
 *  inside it. Written out a third time, it is a second answer to "where does
 *  an app-owned conversation live"
 *  (tests/assistant/conversation-location-single-source.test.ts). */
export const ITEM_CONVERSATIONS_DIR = "conversations";

/** What BOS's own stores write in an item's data directory. */
export const ITEM_DATA_RESERVED = [ITEM_CONVERSATIONS_DIR, "storage.json"] as const;

/** `<canonical data>/app-data/<itemId>` — resolved per call. */
export function itemDataDir(itemId: string): string {
  if (!isSafeItemId(itemId)) throw new Error(`"${itemId}" is not a safe item id`);
  return path.join(canonicalDataDir(), "app-data", itemId);
}

type Use = "read" | "write" | "remove";

/** THE path rule: the absolute path `rel` names inside `dir`, or a refusal
 *  naming the path. */
export function assertItemDataPath(dir: string, rel: string, use: Use): string {
  if (typeof rel !== "string") throw new Error(`an item data path must be a string, not ${typeof rel}`);
  if (path.isAbsolute(rel) || rel.includes("\\") || /^[a-zA-Z]:/.test(rel)) {
    throw new Error(`"${rel}" is not a relative path inside the item's data directory`);
  }
  const abs = path.resolve(dir, rel);
  const inside = path.relative(dir, abs);
  if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new Error(`"${rel}" leaves the item's data directory`);
  }
  if (inside === "") {
    // The directory itself: it CONTAINS what BOS's stores write.
    if (use === "remove") {
      throw new Error(`removing "${rel}" would delete the whole data directory, with ${ITEM_DATA_RESERVED.join(" and ")}, which BOS's own stores write`);
    }
    if (use === "write") throw new Error(`"${rel}" is the data directory itself, not a file in it`);
    return abs;
  }
  const first = inside.split(path.sep)[0];
  const reserved = ITEM_DATA_RESERVED.find((r) => r === first);
  if (reserved) throw new Error(`"${rel}" lies at or under ${reserved}, which BOS's own store writes`);
  return abs;
}

const isAbsent = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

export function makeItemData(itemId: string): ItemData {
  const at = (rel: string, use: Use) => assertItemDataPath(itemDataDir(itemId), rel, use);
  /** One write queue per file, process-wide. */
  const queued = <T>(abs: string, task: () => Promise<T>) => enqueuePerKey(`item-data:${abs}`, task);
  return {
    get dir() {
      return itemDataDir(itemId);
    },
    readJson: async (rel) => {
      const abs = at(rel, "read");
      return readJsonFile(abs, `${itemId} data file ${rel}`);
    },
    writeJson: async (rel, value) => {
      const abs = at(rel, "write");
      await queued(abs, () => writeFileAtomic(abs, JSON.stringify(value, null, 2)));
    },
    readFile: async (rel) => {
      const abs = at(rel, "read");
      try {
        return await fs.readFile(abs);
      } catch (err) {
        if (isAbsent(err)) return undefined;
        throw err;
      }
    },
    writeFile: async (rel, bytes) => {
      const abs = at(rel, "write");
      await queued(abs, () => writeFileAtomic(abs, bytes));
    },
    list: async (rel = "") => {
      const abs = at(rel, "read");
      let names: string[];
      try {
        names = await fs.readdir(abs);
      } catch (err) {
        if (isAbsent(err)) return [];
        throw err;
      }
      // The one listing rule (src/os/fs/dir-entries.ts): an atomic write's temp
      // file and an entry gone by its stat are not listed; any other failure is.
      return (await statDirEntries(abs, names, "/", itemDataDir(itemId))).map((e) => ({ name: e.name, type: e.type, size: e.size, mtimeMs: e.modified }));
    },
    exists: async (rel) => pathExists(at(rel, "read")),
    remove: async (rel) => {
      const abs = at(rel, "remove");
      await queued(abs, () => fs.rm(abs, { recursive: true, force: true }));
    },
  };
}
