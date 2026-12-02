import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { canonicalDataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { isSafeItemId } from "@/os/item-id";
import { parseJson } from "@/os/json-file";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { itemDataDir } from "@/lib/bos-plugins/item-data";

/**
 * Per-app persistent key/value store (028) — the thing behind the SDK `storage`
 * capability and the localStorage shim. App-to-app isolation is the file
 * boundary, keyed on the app id the trusted parent broker supplies (never the
 * sandboxed iframe). An app's id is its item's id.
 *
 * WHERE (057 FR-013a, design §3.7, ADR-7): `storage.json` in the item's own data
 * directory, `<canonical data>/app-data/<id>/` — canonical, so what an app saves
 * while a preview runs is not lost with the preview's discarded clone (it used
 * to be per process, `dataDir()/app-storage/<id>.json`).
 *
 * THE LEGACY FILE STAYS, AS A MIRROR: `<canonical data>/app-storage/<id>.json`.
 * Versions share canonical data — a 057 preview runs beside an older base, a
 * promote is code-only, a discarded preview leaves its files behind — and an
 * older base keeps writing the legacy file (its dataDir() IS canonical data).
 * "Read the old file until the new one exists" would lose every such write the
 * moment the new file existed. So every write goes to both files, and a read
 * loads both: equal (or only one there) → that one; different → the later-
 * modified one wins WHOLLY and is copied over the other. That is complete: new
 * code keeps the two identical, so they differ only when an older BOS
 * read-modify-wrote the legacy file after the last new-code write (starting
 * from the mirrored state, so its file is a whole, newer store), or when a crash
 * fell between the two writes (the newer file holds the write). The mirror is
 * retired by a later spec, once no supported older version can share the data.
 *
 * WHY A QUEUE: a key/value write is a read-modify-write of the WHOLE store, so
 * two writes that overlap both start from the same snapshot and the second
 * erases the first — atomicity does not help. Every operation, reads included,
 * runs on the PROCESS-WIDE write queue (enqueuePerKey, on globalThis): a
 * module-level queue was one per module instance, and Next compiles route
 * handlers into separate module graphs. Two processes (base and a preview) are
 * still not ordered against each other (R-cross-process).
 */

export type AppStore = Record<string, string>;

export interface AppStorage {
  /** The store, `app-data/<id>/storage.json`. */
  readonly file: string;
  read(): Promise<AppStore>;
  get(key: string): Promise<string | null>;
  keys(): Promise<string[]>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

interface StoreFile {
  raw: string;
  store: AppStore;
  mtimeMs: number;
}

/** One file of the pair, or undefined when it is absent. Anything else — a
 *  damaged file, a permission error — is a real failure: read as "no keys", the
 *  next write would erase the namespace. */
async function readOne(file: string): Promise<StoreFile | undefined> {
  let raw: string;
  let mtimeMs: number;
  try {
    [raw, { mtimeMs }] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = parseJson(raw, `app storage ${file}`);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`app storage at ${file} is not a key/value object`);
  }
  return { raw, store: parsed as AppStore, mtimeMs };
}

/** The legacy mirror older versions write (see above) — the one place its
 *  path is stated; uninstall's data deletion removes it too. */
export function legacyAppStorageFile(appId: string): string {
  if (!isSafeItemId(appId)) throw new Error(`"${appId}" is not a safe item id`);
  return path.join(canonicalDataDir(), "app-storage", `${appId}.json`);
}

/** The handle for an app's store, or null when the id is not a safe item id
 *  (it could escape the directory). Paths resolve per call — the data roots are
 *  env-driven. */
export function appStorage(appId: string): AppStorage | null {
  const id = (appId || "").trim();
  if (!isSafeItemId(id)) return null;
  const store = path.join(itemDataDir(id), "storage.json");
  const legacy = legacyAppStorageFile(id);
  const queued = <T>(work: () => Promise<T>) => enqueuePerKey(`app-storage:${store}`, work);

  const load = async (): Promise<AppStore> => {
    const [current, older] = await Promise.all([readOne(store), readOne(legacy)]);
    if (!current && !older) return {};
    if (!current) return older!.store;
    if (!older || current.raw === older.raw) return current.store;
    // They differ: the later write wins wholly, and both files agree again.
    const [winner, otherFile] = older.mtimeMs > current.mtimeMs ? [older, store] : [current, legacy];
    await writeFileAtomic(otherFile, winner.raw);
    return winner.store;
  };
  const save = async (next: AppStore): Promise<void> => {
    const raw = JSON.stringify(next);
    await writeFileAtomic(store, raw);
    await writeFileAtomic(legacy, raw);
  };

  return {
    file: store,
    read: () => queued(load),
    get: (key) => queued(async () => (await load())[key] ?? null),
    keys: () => queued(async () => Object.keys(await load())),
    set: (key, value) =>
      queued(async () => {
        const next = await load();
        next[key] = value;
        await save(next);
      }),
    remove: (key) =>
      queued(async () => {
        const next = await load();
        delete next[key];
        await save(next);
      }),
  };
}
