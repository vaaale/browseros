import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";

/**
 * Per-app persistent key/value store (028) — the thing behind the SDK `storage`
 * capability and the localStorage shim. One namespace file per app at
 * `data/app-storage/<appId>.json`; app-to-app isolation is the file boundary,
 * keyed on the app id the trusted parent broker supplies (never the sandboxed
 * iframe).
 *
 * WHY THIS IS A MODULE AND NOT FOUR LINES IN THE ROUTE: a key/value write here
 * is a read-modify-write of the WHOLE namespace file, so two writes that
 * overlap in time both start from the same snapshot and the second erases the
 * first. Atomicity does not help — each write is individually atomic and
 * complete, which is exactly how a key vanishes. The Agentic Text Editor writes
 * a document snapshot on a debounce and its custom-style registry on every
 * style edit, so an agent's style edit was silently lost whenever a document
 * write was in flight: the tool returned ok, the UI showed the style, and the
 * next reload had never heard of it.
 *
 * So every mutation runs through `serialize`, which keeps ONE promise chain per
 * namespace file. Reads go through it too: a read that overtakes a queued write
 * answers with state that is about to be overwritten.
 *
 * In-process is the right scope. One BOS server owns one data root — a preview
 * or a branch clone has its own root and therefore its own queue, keyed on the
 * resolved path rather than the app id.
 */

export type AppStore = Record<string, string>;

/**
 * The namespace file for an app id, or null when the id could escape the
 * directory. Resolved per call: `dataDir()` is env-driven and changes at
 * runtime (branch clone, per-user container).
 */
export function appStorageFile(appId: string): string | null {
  const id = (appId || "").trim();
  // Conservative filename charset; reject anything that could escape the dir.
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id) || id === "." || id === "..") return null;
  return path.join(dataDir(), "app-storage", `${id}.json`);
}

/** One promise chain per namespace file. */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(file) ?? Promise.resolve();
  const run = previous.then(work);
  // The chain must survive a failed operation — otherwise one rejected write
  // poisons every later one for that app.
  const settled: Promise<unknown> = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(file, settled);
  void settled.then(() => {
    // Keep the map from growing one entry per app forever.
    if (queues.get(file) === settled) queues.delete(file);
  });
  return run;
}

async function readStore(file: string): Promise<AppStore> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    // An app that has never written anything has no file. Anything else — a
    // permission error, a directory in its place — is a real failure, and
    // reporting it as "no keys" would let the next write erase the namespace.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`app storage at ${file} is not a key/value object`);
  }
  return parsed as AppStore;
}

async function writeStore(file: string, store: AppStore): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(store));
}

/** Every key an app holds — the localStorage shim's synchronous hydrate. */
export function readAppStorage(file: string): Promise<AppStore> {
  return serialize(file, () => readStore(file));
}

export function getAppStorageItem(file: string, key: string): Promise<string | null> {
  return serialize(file, async () => (await readStore(file))[key] ?? null);
}

export function appStorageKeys(file: string): Promise<string[]> {
  return serialize(file, async () => Object.keys(await readStore(file)));
}

export function setAppStorageItem(file: string, key: string, value: string): Promise<void> {
  return serialize(file, async () => {
    const store = await readStore(file);
    store[key] = value;
    await writeStore(file, store);
  });
}

export function removeAppStorageItem(file: string, key: string): Promise<void> {
  return serialize(file, async () => {
    const store = await readStore(file);
    delete store[key];
    await writeStore(file, store);
  });
}
