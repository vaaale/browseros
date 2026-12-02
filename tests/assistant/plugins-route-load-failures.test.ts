// An item plugin that fails to load at boot is shown in Settings → Hooks, with
// its cause (spec 057 FR-004, AS1.4; design §3.6, §8 row 5).
//
//   npm run test:unit -- tests/assistant/plugins-route-load-failures.test.ts
//
// instrumentation.ts called loadAllPlugins() and discarded `{ failed }`: a
// plugin that did not load was a line in the log and nothing anywhere a user
// looks. The record is kept by the loader itself — in the function boot calls —
// and read by the Settings route, which Next compiles into a different module
// graph than instrumentation.ts, so the boot here runs through a second
// instance of the loader.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { rmSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { loadAllPlugins, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { uninstallItem } from "../../src/system/items/uninstall";
import { GET as getPlugins } from "../../src/app/api/plugins/route";
import { getInstalledItem } from "../../src/system/items/installed";
import { getItemDisplayName } from "../../src/lib/marketplace/item-manifest";

type Failure = { itemId: string; itemName: string; error: string; at: number; during: string };

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugins-route-load-failures");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const OK = "  return { activate: async () => {} };";

/** Boot as instrumentation.ts does — through its own instance of the loader. */
async function boot(): Promise<void> {
  const loader = freshModule<typeof import("../../src/lib/bos-plugins/loader")>(require.resolve("../../src/lib/bos-plugins/loader"));
  await loader.loadAllPlugins();
}

async function loadFailures(): Promise<Failure[]> {
  const res = await getPlugins();
  expect(res.status).toBe(200);
  return ((await res.json()) as { loadFailures: Failure[] }).loadFailures;
}

/** An installed item whose plugin entry file is gone when BOS next starts. */
async function installedThenBroken(): Promise<string> {
  const id = `load-failure-${process.pid}-${++seq}`;
  await installOwnItem({ id, plugin: OK });
  await loadAllPlugins();
  // The item changes on disk while BOS is down (a pull outside BOS, a bad edit),
  // then BOS restarts.
  await unloadItemPlugin(id);
  rmSync(join(env.dir, "user-marketplaces", "own", "items", id, "plugin", "index.js"));
  return id;
}

test("a plugin that fails to load at boot is listed with its item, cause, time and 'boot'", async () => {
  const id = await installedThenBroken();
  const before = Date.now();

  await boot();

  const failures = await loadFailures();
  // Named as everywhere else in BOS — the one display-name rule.
  const itemName = await getItemDisplayName((await getInstalledItem(id))!);
  expect(failures).toEqual([
    { itemId: id, itemName, error: expect.stringMatching(/plugin\/index\.js.*(Cannot find module|ENOENT)/), at: expect.any(Number), during: "boot" },
  ]);
  expect(failures[0].at).toBeGreaterThanOrEqual(before);
});

test("loading it successfully clears the failure", async () => {
  const id = await installedThenBroken();
  await boot();
  expect((await loadFailures()).map((f) => f.itemId)).toEqual([id]);

  await installOwnItem({ id, plugin: OK }); // the fix, rebuilt
  await boot();

  expect(await loadFailures()).toEqual([]);
});

test("uninstalling the item clears the failure", async () => {
  const id = await installedThenBroken();
  await boot();
  expect((await loadFailures()).map((f) => f.itemId)).toEqual([id]);

  await uninstallItem(id);

  expect(await loadFailures()).toEqual([]);
});
