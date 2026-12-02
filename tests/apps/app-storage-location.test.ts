// An app's `storage` lives in its item's data directory, in canonical data —
// and no write an older BOS makes to the old file is ever lost (spec 057
// FR-013a; design §3.7 "App storage moves in", ADR-7, M3, §8 row 20).
//
//   npm run test:unit -- tests/apps/app-storage-location.test.ts
//
// Two defects:
//  - the store was `dataDir()/app-storage/<id>.json` — PER PROCESS, so what an
//    app saved while a preview ran was lost with the preview's discarded clone
//    (G-4); and its write queue was a module-level Map, which a second module
//    instance does not share;
//  - moving it is not "read the old file until the new one exists": versions
//    share canonical data. A 057 preview runs beside an older base, a promote is
//    code-only, and a discarded preview leaves its files behind. Base, on old
//    code, keeps writing `<canonical>/app-storage/<id>.json` (base's dataDir()
//    IS canonical data), and once the new file existed none of those writes
//    would ever be read again.
// So the legacy file stays a mirror: every write goes to both, and a read takes
// the newer when they differ.
//
// Each "version" here is the process's data dirs set as the Supervisor sets
// them; the older base's write is exactly what today's code does
// (read the whole object, set a key, write it back atomically).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { GET, POST } from "../../src/app/api/app-storage/route";
import { writeFileAtomic } from "../../src/os/atomic-write";

let env: ReturnType<typeof useTestDataDir>;
let previousDataDir: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("app-storage-location");
  previousDataDir = process.env.BOS_DATA_DIR;
});
test.afterEach(async () => {
  process.env.BOS_DATA_DIR = previousDataDir;
  await env.cleanup();
});

const APP = "notes";
const post = (body: Record<string, unknown>) => POST(new Request("http://t/api/app-storage", { method: "POST", body: JSON.stringify(body) }) as never);
async function snapshot(): Promise<Record<string, string>> {
  const res = await GET(new Request(`http://t/api/app-storage?app=${APP}`) as never);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Record<string, string> }).data;
}
const tick = () => new Promise((r) => setTimeout(r, 15));

/** The canonical files: the store, and the legacy file older versions write. */
const storeFile = () => join(env.dir, "app-data", APP, "storage.json");
const legacyFile = () => join(env.dir, "app-storage", `${APP}.json`);
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;

/** What a pre-057 base does on `set`: the whole object, to the legacy file. */
async function olderBaseSets(key: string, value: string): Promise<void> {
  await tick();
  const current = existsSync(legacyFile()) ? read(legacyFile()) : {};
  current[key] = value;
  await writeFileAtomic(legacyFile(), JSON.stringify(current));
}

/** A version whose own data dir is a clone of canonical data. */
function asVersion(name: string): string {
  const clone = env.sibling(name);
  mkdirSync(clone, { recursive: true });
  process.env.BOS_DATA_DIR = clone;
  return clone;
}

test("a write lands in the item's data directory in canonical data, and in the legacy file older versions read", async () => {
  const clone = asVersion("preview");
  await post({ app: APP, op: "set", key: "a", value: "A" });

  expect(read(storeFile())).toEqual({ a: "A" });
  expect(read(legacyFile()), "the mirror keeps an older base current").toEqual({ a: "A" });
  expect(existsSync(join(clone, "app-storage", `${APP}.json`)), "nothing per-process").toBe(false);
});

test("during a preview, an older base's later write is seen, and kept in both files", async () => {
  asVersion("preview");
  await post({ app: APP, op: "set", key: "a", value: "A" });
  await olderBaseSets("b", "B");

  expect(await snapshot()).toEqual({ a: "A", b: "B" });
  expect(read(storeFile())).toEqual({ a: "A", b: "B" });
});

test("after a discarded preview, an older base's writes win over what the preview left behind", async () => {
  const clone = asVersion("preview");
  await post({ app: APP, op: "set", key: "a", value: "A" });
  rmSync(clone, { recursive: true, force: true }); // the preview is discarded
  await olderBaseSets("b", "B");
  await olderBaseSets("c", "C");

  process.env.BOS_DATA_DIR = env.dir; // a later promote: new code on canonical data
  expect(await snapshot()).toEqual({ a: "A", b: "B", c: "C" });
});

test("a crash between the two writes keeps the newer value", async () => {
  process.env.BOS_DATA_DIR = env.dir;
  await post({ app: APP, op: "set", key: "a", value: "A" });
  await tick();
  // The store's write landed; the process died before the legacy file's.
  await writeFileAtomic(storeFile(), JSON.stringify({ a: "A2" }));

  expect(await snapshot()).toEqual({ a: "A2" });
  expect(read(legacyFile())).toEqual({ a: "A2" });
});

test("two module instances writing different keys at once lose neither", async () => {
  process.env.BOS_DATA_DIR = env.dir;
  const other = freshModule<typeof import("../../src/lib/apps/app-storage")>(require.resolve("../../src/lib/apps/app-storage"));
  await Promise.all([
    post({ app: APP, op: "set", key: "x", value: "X" }),
    other.appStorage(APP)!.set("y", "Y"),
    post({ app: APP, op: "set", key: "z", value: "Z" }),
  ]);
  expect(await snapshot()).toEqual({ x: "X", y: "Y", z: "Z" });
});

test("a damaged store is an error naming the file, not an empty store a write would replace", async () => {
  process.env.BOS_DATA_DIR = env.dir;
  mkdirSync(join(env.dir, "app-data", APP), { recursive: true });
  await writeFileAtomic(storeFile(), '{"half":');
  const res = await GET(new Request(`http://t/api/app-storage?app=${APP}`) as never);
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("storage.json");
});
