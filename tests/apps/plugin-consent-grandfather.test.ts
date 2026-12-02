// Items installed before 057 keep working after the upgrade: their consent is
// recorded once, at boot — and never again for anything installed later (spec
// 057 FR-005a, Q-1; design §3.4 "Q-1, decided", S4, §8 row 8).
//
//   npm run test:unit -- tests/apps/plugin-consent-grandfather.test.ts
//
// Before 057 nothing could record a consent, so every marketplace plugin or
// service a user had installed (voice engines, BMAD, Terminal) has none. The new
// boot rules refuse such an item — so without this step an upgrade would switch
// them all off. The step is one-time (a marker, written only when every record
// succeeded, so a failed pass retries next boot). `installed-method-packs` runs
// earlier and refuses an unconsented
// pack, so the step registers again the packs it unblocked.
//
// Driven through runBootSteps with the REAL step list, in its real order.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { writeMarketplace, linkAsBefore057, resetItemPlugins } from "./_item-fixture";
import { methodPackDescriptor } from "../../e2e/_fixtures/method-pack";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";
import { listItemPluginLoadFailures, listLoadedPlugins, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { getMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-consent-grandfather");
});
test.afterEach(async () => {
  await resetItemPlugins();
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const optInFile = () => join(env.dir, "system", ".method-pack-opt-ins.json");
const optIns = (): string[] => (existsSync(optInFile()) ? (JSON.parse(readFileSync(optInFile(), "utf8")) as string[]) : []);
const marker = () => join(env.dir, "system", ".plugin-opt-ins-grandfathered");
const serving = (id: string) => Boolean(matchRoute(id, "GET", "/hello"));
const SERVES = `  sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));\n  return { activate: async () => {} };`;

/** The steps this concerns, taken from the real list in its real order. */
const STEPS = ["user-marketplaces-layout", "installed-method-packs", "plugin-consent-grandfather", "item-plugins"];

/** A restart: nothing in memory, then those boot steps. */
async function boot() {
  for (const m of listLoadedPlugins()) await unloadItemPlugin(m.id);
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  return runBootSteps(bootSteps().filter((s) => STEPS.includes(s.name)), { error: () => undefined });
}

/** Marketplace items as an install made before 057 left them: linked, no consent. */
async function installedBefore057(items: Parameters<typeof writeMarketplace>[2]): Promise<void> {
  const clone = writeMarketplace(env.dir, "acme", items);
  for (const item of items) await linkAsBefore057(join(clone, "items", item.id), item.id);
}

const serviceFiles = (id: string) => ({
  "services/service.json": JSON.stringify({ id, name: id, version: "1.0.0", entry: "index.js" }),
  "services/index.js": "// a worker\n",
});

test("a plugin item and a service item installed before 057 get their consent once, and the plugin runs", async () => {
  const plugin = uid("old-engine");
  const service = uid("old-service");
  await installedBefore057([
    { id: plugin, plugin: SERVES },
    { id: service, files: serviceFiles(service), catalog: { services: { entrypoint: `items/${service}` } } },
  ]);

  const report = await boot();

  expect(report.failed).toEqual([]);
  expect(optIns().sort()).toEqual([plugin, service].sort());
  expect(serving(plugin)).toBe(true);
  expect(existsSync(marker())).toBe(true);

  await boot();
  expect(optIns().sort(), "recorded once, not once per boot").toEqual([plugin, service].sort());
});

test("a pass that cannot record leaves no marker, and the next boot does it", async () => {
  const id = uid("old-engine");
  await installedBefore057([{ id, plugin: SERVES }]);
  writeFileSync(optInFile(), "{ not json");

  const failed = await boot();
  expect(failed.failed.map((f) => f.name)).toContain("plugin-consent-grandfather");
  expect(existsSync(marker())).toBe(false);

  rmSync(optInFile());
  await boot();
  expect(optIns()).toEqual([id]);
  expect(existsSync(marker())).toBe(true);
});

test("a method pack with a plugin, refused by the earlier pack step, is registered by this one", async () => {
  const id = uid("old-pack");
  await installedBefore057([
    {
      id,
      plugin: SERVES,
      files: { "method/method.json": JSON.stringify(methodPackDescriptor({ packId: id })), "method/templates/spec-template.md": "# t\n" },
      catalog: { method: { id, version: "1.0.0", schemaVersion: 1 }, integration: { entrypoint: `items/${id}/plugin`, version: "1.0.0" } },
    },
  ]);

  await boot();

  expect(getMethod(id)).toBeDefined();
  expect(serving(id)).toBe(true);
});

test("an item linked after the one-time pass is refused, and the failure names consent", async () => {
  await boot(); // the upgrade's first boot: nothing installed yet; the marker is written
  expect(existsSync(marker())).toBe(true);

  const id = uid("late-engine");
  await installedBefore057([{ id, plugin: SERVES }]);
  await boot();

  expect(optIns()).not.toContain(id);
  expect(serving(id)).toBe(false);
  expect(listItemPluginLoadFailures()).toEqual([
    expect.objectContaining({ itemId: id, during: "boot", error: expect.stringMatching(/consent/) }),
  ]);
});
