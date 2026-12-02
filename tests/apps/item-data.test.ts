// An item's plugin keeps its own data — JSON and bytes, in canonical data, so it
// survives a discarded preview and an uninstall (spec 057 FR-012 – FR-014,
// SC-004, AS4.1–4.3; design §3.7, M4, §8 row 19).
//
//   npm run test:unit -- tests/apps/item-data.test.ts
//
// Before 057 an item plugin had nowhere to keep data: a built-in plugin's
// PluginContext.dataDir was the PROCESS data root (a preview's throwaway clone),
// and an item plugin got nothing — so items wrote inside their own git-tracked,
// possibly read-only folder (the knowledge-base item does).
//
// The binding is a contract, not a sandbox: the plugin is in-process code. The
// refusals keep the single-writer invariants — `conversations/` belongs to the
// conversation store (059) and `storage.json` to the app storage capability —
// and stop mistakes, including a remove whose target CONTAINS one of them (M4:
// `remove("")` resolves to the directory itself).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { makeItemData } from "../../src/lib/bos-plugins/item-data";
import { uninstallItem } from "../../src/system/items/uninstall";

type Probe = Record<string, unknown> & { refused: Record<string, string> };
const g = globalThis as unknown as { __itemDataProbe?: Probe };

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-data");
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__itemDataProbe;
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 255];

/** A plugin that exercises sdk.data from activate() and records what it saw. */
const PROBE = `
  return { activate: async () => {
    const out = (globalThis.__itemDataProbe = { refused: {} });
    await sdk.data.writeJson("state.json", { mood: "calm", n: 3 });
    await sdk.data.writeFile("cards/a.png", Uint8Array.from(${JSON.stringify(PNG)}));
    out.json = await sdk.data.readJson("state.json");
    out.bytes = Array.from((await sdk.data.readFile("cards/a.png")) || []);
    out.absentJson = await sdk.data.readJson("nope.json");
    out.absentFile = await sdk.data.readFile("nope.bin");
    out.exists = await sdk.data.exists("cards/a.png");
    out.list = (await sdk.data.list("cards")).map((e) => e.name);
    out.dir = sdk.data.dir;
    const attempts = {
      "../x": () => sdk.data.writeJson("../x", 1),
      "/abs": () => sdk.data.writeJson("/abs", 1),
      "conversations/a.json": () => sdk.data.writeJson("conversations/a.json", {}),
      "storage.json": () => sdk.data.writeJson("storage.json", {}),
      "remove ''": () => sdk.data.remove(""),
      "remove '.'": () => sdk.data.remove("."),
      "remove 'a/..'": () => sdk.data.remove("a/.."),
      "writeFile '.'": () => sdk.data.writeFile(".", "x"),
    };
    for (const [label, attempt] of Object.entries(attempts)) {
      try { await attempt(); out.refused[label] = "ALLOWED"; } catch (e) { out.refused[label] = e.message; }
    }
  } };`;

test("a plugin writes JSON and bytes to its own data directory and reads them back unchanged", async () => {
  const id = uid("data-item");
  await installOwnItem({ id, plugin: PROBE });

  const probe = g.__itemDataProbe!;
  expect(probe.json).toEqual({ mood: "calm", n: 3 });
  expect(probe.bytes).toEqual(PNG);
  expect(probe.absentJson).toBeUndefined();
  expect(probe.absentFile).toBeUndefined();
  expect(probe.exists).toBe(true);
  expect(probe.list).toEqual(["a.png"]);
  // In canonical data, under app-data/<id> — never inside the item.
  expect(probe.dir).toBe(join(env.dir, "app-data", id));
  expect([...readFileSync(join(env.dir, "app-data", id, "cards", "a.png"))]).toEqual(PNG);
});

test("paths that leave the directory or reach what BOS's own stores write are refused, naming the path", async () => {
  const id = uid("data-refusals");
  // What the stores own exists, so a remove that reached it would delete it.
  mkdirSync(join(env.dir, "app-data", id, "conversations"), { recursive: true });
  writeFileSync(join(env.dir, "app-data", id, "conversations", "c1.json"), "{}");
  writeFileSync(join(env.dir, "app-data", id, "storage.json"), "{}");

  await installOwnItem({ id, plugin: PROBE });

  const refused = g.__itemDataProbe!.refused;
  for (const [label, message] of Object.entries(refused)) {
    expect(message, label).not.toBe("ALLOWED");
  }
  expect(refused["../x"]).toContain("../x");
  expect(refused["conversations/a.json"]).toMatch(/conversations/);
  expect(refused["storage.json"]).toMatch(/storage\.json/);
  expect(refused["remove ''"]).toMatch(/storage\.json|conversations/);
  expect(existsSync(join(env.dir, "app-data", id, "conversations", "c1.json"))).toBe(true);
  expect(existsSync(join(env.dir, "app-data", id, "storage.json"))).toBe(true);
});

test("a damaged JSON file is an error that names it; only absence reads as absent", async () => {
  const id = uid("data-damaged");
  mkdirSync(join(env.dir, "app-data", id), { recursive: true });
  writeFileSync(join(env.dir, "app-data", id, "broken.json"), '{"half":');
  await expect(makeItemData(id).readJson("broken.json")).rejects.toThrow(/broken\.json/);
  expect(await makeItemData(id).readJson("missing.json")).toBeUndefined();
});

test("it lives in canonical data: a discarded preview does not take it, and another version reads it", async () => {
  const id = uid("data-canonical");
  const canonical = env.dir;
  const previous = process.env.BOS_DATA_DIR;
  try {
    // A preview writes it: its own data dir is a clone, canonical data is shared.
    process.env.BOS_DATA_DIR = join(canonical, "..", `${id}-preview-clone`);
    await makeItemData(id).writeJson("state.json", { from: "preview" });
    // Another version, with another clone, reads it.
    process.env.BOS_DATA_DIR = join(canonical, "..", `${id}-other-clone`);
    expect(await makeItemData(id).readJson("state.json")).toEqual({ from: "preview" });
  } finally {
    process.env.BOS_DATA_DIR = previous;
  }
});

test("uninstall leaves the data in place", async () => {
  const id = uid("data-kept");
  await installOwnItem({ id, plugin: PROBE });
  await uninstallItem(id);
  expect(existsSync(join(env.dir, "app-data", id, "state.json"))).toBe(true);
});

// ── Deleting an item's data, on request (FR-013; design §3.5 step 7) ─────────

import { NextRequest } from "next/server";
import { DELETE as appsDelete } from "../../src/app/api/apps/route";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { GET as itemsGet } from "../../src/app/api/items/route";
import { appStorage } from "../../src/lib/apps/app-storage";

const APP = { "app/index.html": "<!doctype html>" };

async function withData(id: string): Promise<void> {
  await installOwnItem({ id, plugin: PROBE, files: APP });
  await appStorage(id)!.set("k", "v");
  expect(existsSync(join(env.dir, "app-data", id))).toBe(true);
  expect(existsSync(join(env.dir, "app-storage", `${id}.json`))).toBe(true);
}

const gone = (id: string) => !existsSync(join(env.dir, "app-data", id)) && !existsSync(join(env.dir, "app-storage", `${id}.json`));

test("an uninstall asked to delete the data removes the data directory and the legacy storage mirror", async () => {
  const id = uid("data-deleted");
  await withData(id);
  const result = await uninstallItem(id, { deleteData: true });
  expect(gone(id)).toBe(true);
  expect(result.warnings).toEqual([]);
});

test("both uninstall routes carry the request — the Marketplace's and an app row's", async () => {
  const viaMarketplace = uid("data-mkt");
  await withData(viaMarketplace);
  const res = await marketplaceOp(
    new NextRequest("http://t/api/marketplace", { method: "POST", body: JSON.stringify({ op: "uninstall-item", itemId: viaMarketplace, deleteData: true }) }),
  );
  expect(res.status).toBe(200);
  expect(gone(viaMarketplace)).toBe(true);

  const viaAppRow = uid("data-row");
  await withData(viaAppRow);
  expect((await appsDelete(new NextRequest(`http://t/api/apps?id=${viaAppRow}&deleteData=1`, { method: "DELETE" }))).status).toBe(200);
  expect(gone(viaAppRow)).toBe(true);
});

test("the installed items list says which items have data, so the uninstall dialog can offer to delete it", async () => {
  const withIt = uid("has-data");
  await withData(withIt);
  const without = uid("no-data");
  await installOwnItem({ id: without, files: APP });

  const body = (await (await itemsGet()).json()) as { items: { id: string; hasData: boolean }[] };
  expect(body.items.find((i) => i.id === withIt)?.hasData).toBe(true);
  expect(body.items.find((i) => i.id === without)?.hasData).toBe(false);
});

// N-10 (role-play R3, 2026-10-23): `list` answered ENOENT while the item was
// writing. It stats every entry `readdir` returned, and every atomic write puts
// its temp file in the same directory and renames it away — so a listing
// taken during a write could name the temp file and then fail to stat it, and
// role-play's `GET /images` answered 500 now and then. The temp file is BOS's,
// not the item's: it is never listed. An entry gone between `readdir` and
// `stat` is no longer in the directory: it is not listed either, and any other
// stat failure still throws.
test("list never names an atomic write's temp file, and an entry gone before its stat is not a failure", async () => {
  const id = uid("data-list-race");
  const data = makeItemData(id);
  await data.writeJson("images/a.json", { n: 1 });
  const dir = join(env.dir, "app-data", id, "images");
  // An in-flight write's temp file, named as writeFileAtomic names it.
  const { tempPathFor } = await import("../../src/os/atomic-write");
  writeFileSync(tempPathFor(join(dir, "b.json")), "{}");
  // An entry readdir sees and stat cannot: what a rename leaves behind it.
  const { symlinkSync } = await import("fs");
  symlinkSync(join(dir, "renamed-away.json"), join(dir, "gone.json"));

  expect((await data.list("images")).map((e) => e.name)).toEqual(["a.json"]);
});
