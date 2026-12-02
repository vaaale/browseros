// The bundled-asset conflict queue and each copy's provenance are read as
// what they are and replaced, never rewritten in place (spec 057 FR-023;
// design §3.9 "Defects in the same file", §8 row 27).
//
//   npm run test:unit -- tests/services/bundled-asset-queue.test.ts
//
// src/system/marketplace/install/bundledAssets.ts:
//
//   async function readPending(root) {
//     try { … JSON.parse(await fs.readFile(pendingFile(root), "utf8")) … }
//     catch { return []; }
//   }
//
// — a damaged queue read as "no conflicts pending", and the next conflict
// recorded over it wiped every decision still waiting. `writePending` and
// `writeProvenance` wrote with `fs.writeFile` IN PLACE: a DataFS clone shares
// the file by hardlink, so a write in a preview changed base's copy too. And a
// damaged `.installed-from.json` read as "no provenance": the copy was reported
// as the user's own (unknown provenance), not as a file that could not be read.

import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "./_test-env";
import {
  seedItemBundledAssets,
  listPendingBundledAssetConflicts,
  resolveBundledAssetConflict,
} from "../../src/system/marketplace/install/bundledAssets";
import { PROVENANCE_FILE } from "../../src/os/asset-bookkeeping";

const ITEM = "queue-item";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("bundled-asset-queue");
});
test.afterEach(async () => {
  await env.cleanup();
});

/** An installed item bundling agent `helper`. */
async function itemWithAgent(prompt: string): Promise<string> {
  const itemPath = path.join(env.dir, "user-apps", "items", ITEM);
  await fs.mkdir(path.join(itemPath, "agents", "helper"), { recursive: true });
  await fs.writeFile(path.join(itemPath, "agents", "helper", "AGENT.md"), `---\nname: Helper\n---\n${prompt}\n`);
  await fs.mkdir(path.join(env.dir, "system"), { recursive: true });
  await fs.rm(path.join(env.dir, "system", ITEM), { force: true });
  await fs.symlink(itemPath, path.join(env.dir, "system", ITEM), "dir");
  return itemPath;
}

const pendingFile = () => path.join(env.dir, "system", "bundled-asset-conflicts.json");
const provenanceOf = () => path.join(env.dir, "agents", "helper", PROVENANCE_FILE);

test("a damaged conflict queue is reported naming the file, not read as empty", async () => {
  await fs.mkdir(path.dirname(pendingFile()), { recursive: true });
  await fs.writeFile(pendingFile(), "{ not json");
  await expect(listPendingBundledAssetConflicts()).rejects.toThrow(/bundled-asset-conflicts\.json/);
});

test("a queue that is not a list is damaged too", async () => {
  await fs.mkdir(path.dirname(pendingFile()), { recursive: true });
  await fs.writeFile(pendingFile(), '{"kind":"agent"}');
  await expect(listPendingBundledAssetConflicts()).rejects.toThrow(/bundled-asset-conflicts\.json/);
});

test("recording a conflict replaces the queue file: a hardlinked copy keeps what it had", async () => {
  const itemPath = await itemWithAgent("v1");
  await seedItemBundledAssets(itemPath, ITEM);
  await fs.mkdir(path.dirname(pendingFile()), { recursive: true });
  await fs.writeFile(pendingFile(), "[]\n");
  const twin = path.join(env.dir, "twin.json");
  await fs.link(pendingFile(), twin);

  // The user edits the copy, the item ships a new version: a conflict.
  await fs.appendFile(path.join(env.dir, "agents", "helper", "AGENT.md"), "my edit\n");
  await fs.writeFile(path.join(itemPath, "agents", "helper", "AGENT.md"), "---\nname: Helper\n---\nv2\n");
  const result = await seedItemBundledAssets(itemPath, ITEM);
  expect(result.conflicts.map((c) => c.id)).toEqual(["helper"]);

  expect((await listPendingBundledAssetConflicts()).map((c) => c.id)).toEqual(["helper"]);
  expect(await fs.readFile(twin, "utf8")).toBe("[]\n");
});

test("writing provenance replaces the file: a hardlinked copy keeps what it had", async () => {
  const itemPath = await itemWithAgent("v1");
  await seedItemBundledAssets(itemPath, ITEM);
  const before = await fs.readFile(provenanceOf(), "utf8");
  const twin = path.join(env.dir, "twin-provenance.json");
  await fs.link(provenanceOf(), twin);

  // The user edits the copy, the item updates, the user keeps theirs: the
  // decision is written into the provenance.
  await fs.appendFile(path.join(env.dir, "agents", "helper", "AGENT.md"), "my edit\n");
  await fs.writeFile(path.join(itemPath, "agents", "helper", "AGENT.md"), "---\nname: Helper\n---\nv2\n");
  const [conflict] = (await seedItemBundledAssets(itemPath, ITEM)).conflicts;
  await resolveBundledAssetConflict(conflict, "keep");

  expect(await fs.readFile(provenanceOf(), "utf8")).not.toBe(before);
  expect(await fs.readFile(twin, "utf8")).toBe(before);
});

test("a damaged provenance file is a seeding failure naming it, not a copy of unknown origin", async () => {
  const itemPath = await itemWithAgent("v1");
  await seedItemBundledAssets(itemPath, ITEM);
  await fs.writeFile(provenanceOf(), "{ damaged");
  await fs.writeFile(path.join(itemPath, "agents", "helper", "AGENT.md"), "---\nname: Helper\n---\nv2\n");

  const result = await seedItemBundledAssets(itemPath, ITEM);
  expect(result.conflicts).toEqual([]);
  expect(result.failures.join("\n")).toMatch(/\.installed-from\.json/);
});
