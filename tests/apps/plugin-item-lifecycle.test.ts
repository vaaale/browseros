// An item's plugin is loaded and unloaded by BOS — what it registered goes away
// with it, and a plugin that fails to start or stop says so.
//
//   npm run test:unit -- tests/apps/plugin-item-lifecycle.test.ts
//
// The bugs (src/lib/bos-plugins/loader.ts, src/lib/marketplace/client.ts):
//
//  1. Uninstall relied on the plugin's OWN deactivate() to unregister its
//     routes, voice engine, settings panel, … The loader handed every plugin
//     the raw register* functions and kept no record of what it registered, so
//     a plugin that forgot one left it live — a voice engine still selectable,
//     a route still answering — after its files were gone.
//  2. uninstallBosPlugin caught a throwing deactivate() and only logged it
//     (`logger().warn(...)`), so the caller was told the uninstall was clean.
//  3. loadPlugin() console.error'd and RETURNED when the import or activate()
//     failed. A marketplace install then reported success for a plugin that
//     never loaded, and whatever activate() had registered before throwing
//     stayed registered.
//
// Driven through the boot loader (`loadAllPlugins`) and the Marketplace
// app's uninstall (`uninstallItem`).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { resetItemPlugins } from "./_item-fixture";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { loadAllPlugins, loadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { uninstallItem } from "../../src/system/items/uninstall";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { listSettingsPanels } from "../../src/lib/bos-plugins/settings-registry";
import { getVoiceEngine } from "../../src/lib/voice/engine-registry";

let env: ReturnType<typeof useTestDataDir>;
/** The user's own marketplace the items live in (071). */
let own: string;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-item-lifecycle");
  own = makeMarketplace(env.dir, "own");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

/** An installed item with a plugin facet. `body` is the inside of the plugin's
 *  factory: it has `sdk` and `id` in scope and must return {activate, deactivate}.
 *  The user's own item (in one of their marketplaces): a marketplace item's code would also need
 *  the user's consent (057), which is not what this file is about. */
function installedPluginItem(body: string): string {
  const id = `probe-plugin-${process.pid}-${++seq}`;
  const itemDir = join(own, "items", id);
  mkdirSync(join(itemDir, "plugin"), { recursive: true });
  writeFileSync(join(itemDir, "plugin", "bos-plugin.json"), JSON.stringify({ id, name: id, version: "0.0.0", entry: "index.js" }));
  writeFileSync(join(itemDir, "plugin", "index.js"), `module.exports = function (sdk) {\n  const id = ${JSON.stringify(id)};\n${body}\n};\n`);
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(itemDir, join(env.dir, "system", id));
  return id;
}

/** Registers one of everything, and a deactivate() that cleans up NOTHING. */
const REGISTERS_EVERYTHING = `
  sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));
  sdk.registerVoiceEngine({ id: id + "-engine", displayName: "Probe", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  sdk.registerSettingsPanel({ pluginId: id, label: "Probe", icon: "Box", order: 1, configSchema: {}, secretFields: [] });
`;

const registered = (id: string) => ({
  route: Boolean(matchRoute(id, "GET", "/hello")),
  engine: Boolean(getVoiceEngine(`${id}-engine`)),
  panel: listSettingsPanels().some((p) => p.pluginId === id),
});

test("uninstall removes everything the plugin registered, even when its deactivate() cleans up nothing", async () => {
  const id = installedPluginItem(`${REGISTERS_EVERYTHING}\n  return { activate: async () => {}, deactivate: async () => {} };`);
  await loadAllPlugins();
  expect(registered(id)).toEqual({ route: true, engine: true, panel: true });

  const result = await uninstallItem(id);

  expect(registered(id)).toEqual({ route: false, engine: false, panel: false });
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
  expect(result.warnings).toEqual([]);
});

test("a deactivate() that throws is reported, and the item is still fully uninstalled", async () => {
  const id = installedPluginItem(
    `${REGISTERS_EVERYTHING}\n  return { activate: async () => {}, deactivate: async () => { throw new Error("boom: socket would not close"); } };`,
  );
  await loadAllPlugins();

  const result = await uninstallItem(id);

  expect(registered(id)).toEqual({ route: false, engine: false, panel: false });
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
  expect(result.warnings.join("\n")).toContain("boom: socket would not close");
});

test("a plugin whose activate() throws fails to load, and leaves nothing registered", async () => {
  const id = installedPluginItem(`
  return {
    activate: async () => {
      ${REGISTERS_EVERYTHING}
      throw new Error("boom: no API key configured");
    },
  };`);

  await expect(loadItemPlugin(id)).rejects.toThrow("boom: no API key configured");
  expect(registered(id)).toEqual({ route: false, engine: false, panel: false });
});

test("at boot, one plugin failing to load does not stop the others, and is reported", async () => {
  const bad = installedPluginItem(`  return { activate: async () => { throw new Error("boom: bad plugin"); } };`);
  const good = installedPluginItem(`${REGISTERS_EVERYTHING}\n  return { activate: async () => {} };`);

  const { failed } = await loadAllPlugins();

  expect(registered(good)).toEqual({ route: true, engine: true, panel: true });
  expect(failed.map((f) => f.id)).toEqual([bad]);
  expect(failed[0].error).toContain("boom: bad plugin");
  await uninstallItem(good);
});
