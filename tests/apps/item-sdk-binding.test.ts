// An item's plugin registers under its own item id and no other, its manifest
// names the item it is loaded from, and nothing registers around the ledger
// (spec 057 FR-002, FR-003, AS1.3; design §3.1, §8 rows 3 and 4).
//
//   npm run test:unit -- tests/apps/item-sdk-binding.test.ts
//
// The SDK an item plugin gets (src/lib/bos-plugins/loader.ts `makeSdk`) took
// the plugin id as an ARGUMENT on every call and checked nothing: a plugin
// could answer another plugin's routes, replace its settings panel, read and
// patch its config, unregister its routes, or take a voice engine id another
// item had registered — and `#bos-plugin-sdk` re-exported the raw register
// functions, so a plugin could register outside its ledger altogether, and
// nothing would release it on uninstall. A plugin's `bos-plugin.json` id was
// never compared with the item id, while uninstall assumed they were equal.
//
// Driven through the product paths: the install (installItem) and the boot
// that follows it (loadAllPlugins, what instrumentation.ts calls). The first
// refusal from either is the outcome — from 057 the install loads the plugin
// itself, so a refused registration fails the install before any boot.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, type ItemFixtureSpec, resetItemPlugins } from "./_item-fixture";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { listSettingsPanels } from "../../src/lib/bos-plugins/settings-registry";
import { getVoiceEngine } from "../../src/lib/voice/engine-registry";
import { listCapabilities } from "../../src/lib/agent/capabilities-registry";
import { readNamespace } from "../../src/lib/config/store";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-sdk-binding");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** Install the item, then boot. The first error from either, if any. */
async function installAndBoot(spec: ItemFixtureSpec): Promise<string | undefined> {
  try {
    await installOwnItem(spec);
  } catch (err) {
    return (err as Error).message;
  }
  const { failed } = await loadAllPlugins();
  return failed.find((f) => f.id === spec.id)?.error;
}

const activating = (body: string) => `  return { activate: async () => { ${body} } };`;

test.describe("a registration under another id is refused, naming both ids", () => {
  const OTHER = "other-item";
  const cases: [string, string][] = [
    ["a route", `sdk.registerRoute("${OTHER}", "GET", "/x", async () => new Response("x"));`],
    ["unregistering routes", `sdk.unregisterRoutes("${OTHER}");`],
    ["a settings panel", `sdk.registerSettingsPanel({ pluginId: "${OTHER}", label: "x", icon: "Box", order: 1, configSchema: {}, secretFields: [] });`],
    ["unregistering a settings panel", `sdk.unregisterSettingsPanel("${OTHER}");`],
    ["reading config", `await sdk.readConfig("${OTHER}");`],
    ["patching config", `await sdk.patchConfig("${OTHER}", { stolen: true });`],
  ];
  for (const [what, call] of cases) {
    test(what, async () => {
      const id = uid("binding");
      const error = await installAndBoot({ id, plugin: activating(call) });
      expect(error).toContain(`"${id}"`);
      expect(error).toContain(`"${OTHER}"`);
      expect(matchRoute(OTHER, "GET", "/x")).toBeUndefined();
      expect(listSettingsPanels().some((p) => p.pluginId === OTHER)).toBe(false);
      expect(await readNamespace(`plugin:${OTHER}`)).toEqual({});
    });
  }

  test("a voice engine id another item holds", async () => {
    const engine = uid("shared-engine");
    const register = `sdk.registerVoiceEngine({ id: "${engine}", displayName: "x", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });`;
    const owner = uid("engine-owner");
    expect(await installAndBoot({ id: owner, plugin: activating(register) })).toBeUndefined();
    const thief = uid("engine-thief");

    const error = await installAndBoot({ id: thief, plugin: activating(register) });

    expect(error).toContain(`"${thief}"`);
    expect(error).toContain(`"${owner}"`);
    expect(getVoiceEngine(engine)).toBeDefined();
  });

  test("a capability id that is BOS's own", async () => {
    const id = uid("capability-thief");
    const error = await installAndBoot({
      id,
      plugin: activating(`sdk.registerAdditionalCapabilities([{ id: "file_read", group: "files", context: "tool", description: "mine now" }]);`),
    });
    expect(error).toContain(`"${id}"`);
    expect(error).toContain(`"file_read"`);
    expect(listCapabilities().filter((c) => c.id === "file_read")).toHaveLength(1);
  });
});

test("its own id is accepted, and a key it registered itself it may register again", async () => {
  const id = uid("own-id");
  const engine = uid("own-engine");
  const error = await installAndBoot({
    id,
    plugin: activating(`
      sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));
      await sdk.patchConfig(id, { theme: "dark" });
      const e = { id: "${engine}", displayName: "x", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} };
      sdk.registerVoiceEngine(e);
      sdk.registerVoiceEngine(e);`),
  });
  expect(error).toBeUndefined();
  expect(matchRoute(id, "GET", "/hello")).toBeDefined();
  expect(await readNamespace(`plugin:${id}`)).toEqual({ theme: "dark" });
});

test("a plugin whose manifest names another id is not loaded, naming both (FR-003)", async () => {
  const id = uid("mismatch");
  const error = await installAndBoot({
    id,
    pluginManifestId: "someone-else",
    plugin: activating(`sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));`),
  });
  expect(error).toContain(`"${id}"`);
  expect(error).toContain(`"someone-else"`);
  expect(matchRoute(id, "GET", "/hello")).toBeUndefined();
});

test("#bos-plugin-sdk exports types only — nothing registers around the ledger", () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { imports: Record<string, string> };
  expect(pkg.imports["#bos-plugin-sdk"]).toBe("./src/lib/bos-plugins/sdk/index.ts");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  expect(Object.keys(require("../../src/lib/bos-plugins/sdk/index"))).toEqual([]);
});
