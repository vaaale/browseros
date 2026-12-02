// An item's plugin DECLARES what it uses — `"uses": ["embeddings"]` in
// `plugin/bos-plugin.json` — read by ONE function that the SDK gate, the
// consent dialogs and Settings → Apps all go through (065 FR-009, C-2; design
// §5.1, D-5, §8 row 6).
//
//   npm run test:unit -- tests/apps/plugin-uses.test.ts
//
// Before 065 `plugin/bos-plugin.json` was read in four places, each its own way
// (design fact 7): the loader, `/api/items`' `pluginMeta` (logic in a route),
// `installItem`'s id check, and `declaredItemName`. A fifth reader for `uses`
// would have let the gate and the screens disagree about what an item
// declares. An author's typo (`"embedding"`) must fail where it is made — the
// install, the load — not at the first call.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";

/** The marketplace installOwnItem makes for a data dir that has none (071). */
const OWN = "own";
import { pluginUsesOf } from "../../src/lib/bos-plugins/manifest";
import { loadAllPlugins, listItemPluginLoadFailures, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { GET as itemsGet } from "../../src/app/api/items/route";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-uses");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const PLUGIN = "  return { activate: async () => {} };";
const WHERE = "items/x/plugin/bos-plugin.json";

test("pluginUsesOf: a declared list reads back; absent is []; duplicates collapse", () => {
  expect(pluginUsesOf({ id: "x", uses: ["embeddings"] }, WHERE)).toEqual(["embeddings"]);
  expect(pluginUsesOf({ id: "x" }, WHERE)).toEqual([]);
  expect(pluginUsesOf({ id: "x", uses: ["embeddings", "embeddings"] }, WHERE)).toEqual(["embeddings"]);
});

// 062 FR-012, C-4: a plugin that calls MCP declares it. A second row of the
// same vocabulary — read back in the item's declared order.
test("pluginUsesOf: \"mcp\" is a known declaration, alone and beside embeddings, in the declared order", () => {
  expect(pluginUsesOf({ id: "x", uses: ["mcp"] }, WHERE)).toEqual(["mcp"]);
  expect(pluginUsesOf({ id: "x", uses: ["embeddings", "mcp"] }, WHERE)).toEqual(["embeddings", "mcp"]);
  expect(pluginUsesOf({ id: "x", uses: ["mcp", "embeddings"] }, WHERE)).toEqual(["mcp", "embeddings"]);
});

for (const [label, uses] of [
  ["not a list", "embeddings"],
  ["an unknown use (a typo)", ["embedding"]],
  ["not a string", [7]],
] as const) {
  test(`pluginUsesOf: ${label} throws, naming the file and the vocabulary`, () => {
    let err: Error | undefined;
    try {
      pluginUsesOf({ id: "x", uses }, WHERE);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain(WHERE);
    expect(err?.message).toContain('"embeddings"');
  });
}

test("an installed item whose manifest declares an unknown use fails its load, with the cause recorded", async () => {
  const id = uid("typo");
  await installOwnItem({ id, plugin: PLUGIN });
  await unloadItemPlugin(id);
  // The author edits the manifest in place (an item in their own marketplace is theirs).
  const manifest = join(env.dir, "user-marketplaces", OWN, "items", id, "plugin", "bos-plugin.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), uses: ["embedding"] }));

  const { failed } = await loadAllPlugins();

  expect(failed.map((f) => f.id)).toEqual([id]);
  const recorded = listItemPluginLoadFailures().find((f) => f.itemId === id);
  expect(recorded?.error).toContain('"embedding"');
  expect(recorded?.error).toContain('"embeddings"');
});

test("installItem refuses an unknown use before writing anything", async () => {
  const id = uid("typo-install");

  await expect(installOwnItem({ id, plugin: PLUGIN, pluginUses: ["embedding"] })).rejects.toThrow(/"embedding"/);

  expect(existsSync(join(env.dir, "user-marketplaces", OWN, "items", id))).toBe(false);
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
});

test("GET /api/items reports each item's uses — [] for a plugin without the declaration and for an item without a plugin", async () => {
  const declares = uid("declares");
  const silent = uid("silent");
  const appOnly = uid("app-only");
  await installOwnItem({ id: declares, plugin: PLUGIN, pluginUses: ["embeddings"] });
  await installOwnItem({ id: silent, plugin: PLUGIN });
  await installOwnItem({ id: appOnly, files: { "app/index.html": "<!doctype html>" } });

  const { items } = (await (await itemsGet()).json()) as { items: { id: string; uses?: string[] }[] };
  const usesOf = (id: string) => items.find((i) => i.id === id)?.uses;

  expect(usesOf(declares)).toEqual(["embeddings"]);
  expect(usesOf(silent)).toEqual([]);
  expect(usesOf(appOnly)).toEqual([]);
});

test("GET /api/items reports \"mcp\" beside embeddings, in the item's order (062)", async () => {
  const both = uid("both");
  await installOwnItem({ id: both, plugin: PLUGIN, pluginUses: ["embeddings", "mcp"] });

  const { items } = (await (await itemsGet()).json()) as { items: { id: string; uses?: string[] }[] };

  expect(items.find((i) => i.id === both)?.uses).toEqual(["embeddings", "mcp"]);
});
