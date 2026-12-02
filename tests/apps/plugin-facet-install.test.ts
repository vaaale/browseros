// Installing an item loads its plugin when — and only when — a boot would
// (spec 057 FR-005, AS1.5; design §3.4, ADR-5, §8 row 6).
//
//   npm run test:unit -- tests/apps/plugin-facet-install.test.ts
//
// Three ways install and boot disagreed (design facts 2 and 3):
//  - a marketplace install loaded a plugin only under the catalog keys
//    `integration` / `voiceEngine`; `serverPlugin` was parsed, badged and
//    repaired but never installed, and a serverPlugin-only item was refused as
//    "nothing installable" — while the next boot loaded its plugin anyway;
//  - an item whose catalog lists only `app` but which ships `plugin/` installed
//    without its plugin, which then appeared at the next boot;
//  - an install of the user's own item (installItem, the app_build path) never loaded a
//    plugin at all: only the next restart did.
// Install now reads the facets from the ONE installed-item scan, as boot does.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, installOwnItem, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { withStubSupervisor } from "./_stub-supervisor";
import { installItem } from "../../src/lib/apps/store";
import { loadAllPlugins, listLoadedPlugins, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-facet-install");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const SERVES = `  sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));\n  return { activate: async () => {} };`;
const serving = (id: string) => Boolean(matchRoute(id, "GET", "/hello"));

/** A restart: nothing in memory, then the boot pass. */
async function restart(): Promise<void> {
  for (const m of listLoadedPlugins()) await unloadItemPlugin(m.id);
  const { failed } = await loadAllPlugins();
  if (failed.length) throw new Error(`boot failed: ${JSON.stringify(failed)}`);
}

test("a marketplace item whose catalog lists only `serverPlugin` installs, and its plugin runs at once", async () => {
  const id = uid("server-plugin-only");
  writeMarketplace(env.dir, "acme", [{ id, plugin: SERVES }]);

  await installFixtureWithConsent("acme", id);

  expect(serving(id)).toBe(true);
  await restart();
  expect(serving(id)).toBe(true);
});

test("an item that ships plugin/ but whose catalog lists only `app` gets its plugin at install, as boot gives it", async () => {
  const id = uid("app-listed");
  writeMarketplace(env.dir, "acme", [
    {
      id,
      plugin: SERVES,
      files: { "app/index.html": "<!doctype html><title>x</title>" },
      catalog: { app: { entrypoint: `items/${id}/app`, runtime: "iframe" } },
    },
  ]);

  await installFixtureWithConsent("acme", id);

  expect(serving(id)).toBe(true);
  await restart();
  expect(serving(id)).toBe(true);
});

test("an own-marketplace install into this process's own root loads the plugin then, not at the next restart", async () => {
  const id = uid("own-plugin");
  await installOwnItem({ id, plugin: SERVES });
  expect(serving(id)).toBe(true);
});

test("a feature-branch install loads nothing here — the branch's preview boots it", async () => {
  const clone = env.sibling("clone");
  // 071: the branch is tied to one of the user's marketplaces, which its data
  // clone has mounted.
  makeMarketplace(env.dir, "own");
  makeMarketplace(clone, "own");
  await setBranchScope("bos/testfixture-some-feature", { kind: "marketplace-item", marketplaceId: "own" });
  const id = uid("branch-plugin");
  await withStubSupervisor(clone, async () => {
    const res = await installItem(
      { name: id, id, files: { "plugin/bos-plugin.json": JSON.stringify({ id, name: id, version: "1.0.0" }), "plugin/index.js": `module.exports = function (sdk) {\n  const id = ${JSON.stringify(id)};\n${SERVES}\n};\n` } },
      { draft: true, branch: "bos/testfixture-some-feature" },
    );
    expect(res.branch).toBe("bos/testfixture-some-feature");
  });
  expect(serving(id)).toBe(false);
});
