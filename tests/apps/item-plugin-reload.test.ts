// An installed item updated in place gets its new plugin code at once — the
// old code released first, the new code loaded through the item's link, its
// hook sets back in their configured order and state (spec 057 Edge Cases,
// FR-005; design §3.4 "An item updated in place", S7, §8 row 35).
//
//   npm run test:unit -- tests/apps/item-plugin-reload.test.ts
//
// loadPlugin returned early for an id it already held (loader.ts), so a
// marketplace sync or a rebuild put new files on disk and BOS kept running
// the old code until a restart. Loading again is not enough by itself: Node
// caches a required module by its REALPATH, while the loader reaches the item
// through `system/<id>`, and a plugin may require its item's own modules
// outside `plugin/` — a purge keyed by the link path, or by `plugin/` only,
// keeps the old code.
//
// Plain Node here; the same path under the real server is proven live by
// e2e/057-plugin-channel.spec.ts (R-reload).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { listItemPluginLoadFailures, reloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { getPlugin, readPluginsConfig } from "../../src/lib/plugins/registry";
import { savePluginSettings } from "../../src/lib/plugins/settings";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-plugin-reload");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const PLUGIN = (version: string, extraRoute: boolean) => `
  const word = require("../lib/word.js");
  sdk.registerRoute(id, "GET", "/hello", async () => new Response(word + " ${version}"));
  ${extraRoute ? `sdk.registerRoute(id, "GET", "/old", async () => new Response("old"));` : ""}
  return {
    activate: async () => {
      sdk.registerHooks({ id: "a", hooks: { extendSystemPrompt: async () => undefined } });
      sdk.registerHooks({ id: "b", hooks: { extendSystemPrompt: async () => undefined } });
    },
  };`;

async function answer(id: string, path: string): Promise<string | undefined> {
  const handler = matchRoute(id, "GET", path);
  if (!handler) return undefined;
  const ctx = { pluginId: id, log: { info: () => undefined, warn: () => undefined, error: () => undefined } };
  return (await handler(new Request(`http://bos.test/api/plugin/${id}${path}`), ctx)).text();
}

async function installedV1(): Promise<{ id: string; dir: string }> {
  const id = `reload-${process.pid}-${++seq}`;
  await installOwnItem({ id, plugin: PLUGIN("v1", true), files: { "lib/word.js": `module.exports = "first";\n` } });
  // installOwnItem's marketplace, `own` (071: user-marketplaces/<id>/).
  return { id, dir: join(env.dir, "user-marketplaces", "own", "items", id) };
}

/** The author's edit of the item's files (a pull, a rebuild). */
function edit(dir: string, id: string, plugin: string, word: string): void {
  writeFileSync(join(dir, "plugin", "index.js"), `module.exports = function (sdk) {\n  const id = ${JSON.stringify(id)};\n${plugin}\n};\n`);
  writeFileSync(join(dir, "lib", "word.js"), `module.exports = ${JSON.stringify(word)};\n`);
}

test("the new code answers — the plugin and a module outside plugin/ — and the old code's routes are gone", async () => {
  const { id, dir } = await installedV1();
  expect(await answer(id, "/hello")).toBe("first v1");
  expect(await answer(id, "/old")).toBe("old");

  edit(dir, id, PLUGIN("v2", false), "second");
  await reloadItemPlugin(id);

  expect(await answer(id, "/hello")).toBe("second v2");
  expect(await answer(id, "/old")).toBeUndefined();
});

test("its hook sets come back in their configured order and state", async () => {
  const { id, dir } = await installedV1();
  await savePluginSettings(`${id}:a`, { active: false });
  const before = await readPluginsConfig();

  edit(dir, id, PLUGIN("v2", false), "second");
  await reloadItemPlugin(id);

  expect(getPlugin(`${id}:a`)).toBeDefined();
  expect(getPlugin(`${id}:b`)).toBeDefined();
  const after = await readPluginsConfig();
  expect(after.active).toEqual(before.active);
  expect(after.disabled).toEqual(before.disabled);
});

test("a reload whose new code throws leaves the plugin unloaded — never half old — and records the failure as 'update'", async () => {
  const { id, dir } = await installedV1();

  edit(dir, id, `  return { activate: async () => { throw new Error("boom: v3 is broken"); } };`, "third");
  await expect(reloadItemPlugin(id)).rejects.toThrow("boom: v3 is broken");

  expect(await answer(id, "/hello")).toBeUndefined();
  expect(getPlugin(`${id}:a`)).toBeUndefined();
  expect(listItemPluginLoadFailures()).toEqual([
    { itemId: id, error: expect.stringContaining("boom: v3 is broken"), at: expect.any(Number), during: "update" },
  ]);
});
