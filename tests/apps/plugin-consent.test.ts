// A marketplace item that ships server code runs only with the user's explicit
// consent for that item — given in the install flow, checked before anything is
// linked or loaded, recorded atomically, and forgotten at uninstall (spec 057
// FR-005a; design §3.4, ADR-4, §8 row 7).
//
//   npm run test:unit -- tests/apps/plugin-consent.test.ts
//
// Before 057:
//  - voice-engine and integration items installed and ran their plugin with no
//    question asked;
//  - the method packs' per-pack opt-in existed, but nothing in the product
//    recorded one (recordOriginOptIn had no caller), so a marketplace pack with
//    a plugin could not be installed at all — and its gate ran AFTER the
//    install had already loaded the plugin (design fact 2): BMAD's code ran,
//    then the pack was refused, leaving the link and the running plugin behind;
//  - revokeOriginOptIn rewrote the file in place (`fs.writeFile`), so a
//    hardlinked data clone saw the change, and concurrent record/revoke
//    read-modify-writes lost entries.
// The user's own user-apps items are their own work and need no consent.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, linkSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, installOwnItem, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { methodPackDescriptor } from "../../e2e/_fixtures/method-pack";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { uninstallItem } from "../../src/system/items/uninstall";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { loadAllPlugins, listLoadedPlugins, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { getMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { registerInstalledMethodPacks } from "../../src/lib/specs/method/install";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { ItemOriginRefusedError, recordOriginOptIn, revokeOriginOptIn, hasOriginOptIn } from "../../src/system/items/origin-opt-in";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-consent");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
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
const linked = (id: string) => existsSync(join(env.dir, "system", id));
const serving = (id: string) => Boolean(matchRoute(id, "GET", "/hello"));

/** A plugin that leaves a marker the moment its code runs, and serves /hello. */
const MARKS = (marker: string) => `
  require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");
  sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));
  return { activate: async () => {} };`;

function voiceEngineItem(): { id: string; marker: string } {
  const id = uid("engine");
  const marker = join(env.dir, `${id}.ran`);
  writeMarketplace(env.dir, "acme", [{ id, plugin: MARKS(marker), catalog: { voiceEngine: { entrypoint: `items/${id}/plugin`, version: "1.0.0" } } }]);
  return { id, marker };
}

async function restart(): Promise<void> {
  for (const m of listLoadedPlugins()) await unloadItemPlugin(m.id);
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await registerInstalledMethodPacks();
  await loadAllPlugins();
}

function opRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
}

test("(a) without consent nothing is linked and none of its code runs; the route asks with a 409", async () => {
  const { id, marker } = voiceEngineItem();

  const refusal = await installMarketplaceItem("acme", id).catch((err: unknown) => err);
  expect(refusal).toBeInstanceOf(ItemOriginRefusedError);
  expect((refusal as ItemOriginRefusedError).code).toBe("plugin-consent-required");
  expect(linked(id)).toBe(false);
  expect(existsSync(marker), "the plugin's code never ran").toBe(false);

  const res = await marketplaceOp(opRequest({ op: "install-item", id: "acme", itemId: id }));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "plugin-consent-required", itemId: id, itemName: id, marketplaceId: "acme" });
  expect(linked(id)).toBe(false);
});

test("(b) with consent it installs, the consent is recorded, and it runs again after a restart", async () => {
  const { id } = voiceEngineItem();

  await installFixtureWithConsent("acme", id);

  expect(serving(id)).toBe(true);
  expect(optIns()).toContain(id);
  await restart();
  expect(serving(id)).toBe(true);
});

test("(c) uninstall forgets the consent — replacing the file, not rewriting it — and (d) a reinstall asks again", async () => {
  const { id } = voiceEngineItem();
  await installFixtureWithConsent("acme", id);
  // A feature branch's data clone hardlinks this file; it must keep its copy.
  const clone = join(env.dir, "clone-opt-ins.json");
  linkSync(optInFile(), clone);

  await uninstallItem(id);

  expect(optIns()).not.toContain(id);
  expect(JSON.parse(readFileSync(clone, "utf8"))).toContain(id);
  await expect(installMarketplaceItem("acme", id)).rejects.toThrow(ItemOriginRefusedError);
});

test("(e) the user's own user-apps item needs no consent", async () => {
  const id = uid("own");
  await installOwnItem({ id, plugin: MARKS(join(env.dir, `${id}.ran`)) });
  expect(serving(id)).toBe(true);
  expect(optIns()).toEqual([]);
});

test("(f) a method pack with a plugin is refused before its plugin's code runs; with consent both register, also after a restart", async () => {
  const id = uid("pack");
  const marker = join(env.dir, `${id}.ran`);
  writeMarketplace(env.dir, "acme", [
    {
      id,
      plugin: MARKS(marker),
      files: {
        "method/method.json": JSON.stringify(methodPackDescriptor({ packId: id })),
        "method/templates/spec-template.md": "# template\n",
      },
      catalog: {
        method: { id, version: "1.0.0", schemaVersion: 1 },
        integration: { entrypoint: `items/${id}/plugin`, version: "1.0.0" },
      },
    },
  ]);

  await expect(installMarketplaceItem("acme", id)).rejects.toThrow(ItemOriginRefusedError);
  expect(existsSync(marker)).toBe(false);
  expect(getMethod(id)).toBeUndefined();
  expect(linked(id)).toBe(false);

  await installFixtureWithConsent("acme", id);
  expect(getMethod(id)).toBeDefined();
  expect(serving(id)).toBe(true);

  await restart();
  expect(getMethod(id)).toBeDefined();
  expect(serving(id)).toBe(true);
});

test("(g) an install that fails after consent was given leaves no consent and no item behind", async () => {
  const id = uid("bad-app");
  writeMarketplace(env.dir, "acme", [
    {
      id,
      plugin: MARKS(join(env.dir, `${id}.ran`)),
      // An app facet with no index.html: the app step fails, after the plugin's.
      files: { "app/README.md": "no index here" },
      catalog: { app: { entrypoint: `items/${id}/app`, runtime: "iframe" } },
    },
  ]);

  await expect(installFixtureWithConsent("acme", id)).rejects.toThrow(/index\.html/);

  expect(optIns()).not.toContain(id);
  expect(linked(id)).toBe(false);
  expect(serving(id)).toBe(false);
});

test("(h) concurrent records and revokes lose no entry", async () => {
  mkdirSync(join(env.dir, "system"), { recursive: true });
  await Promise.all([recordOriginOptIn("item-a"), recordOriginOptIn("item-b"), recordOriginOptIn("item-c")]);
  expect(optIns().sort()).toEqual(["item-a", "item-b", "item-c"]);

  await Promise.all([revokeOriginOptIn("item-a"), recordOriginOptIn("item-d"), revokeOriginOptIn("item-c")]);
  expect(optIns().sort()).toEqual(["item-b", "item-d"]);
  expect(await hasOriginOptIn("item-b")).toBe(true);
});

// ── 065: the consent names what the plugin declares it uses (C-2, T017) ─────
// An item that sends text to the user's embeddings model — billed, on a paid
// provider — says so in the one question the user is asked. Read from the
// CLONE's manifest by the one reader, before anything is linked.

test("(i) the install refusal and its 409 carry the plugin's declared uses — [] for an item without the declaration", async () => {
  const declares = uid("recall");
  const silent = uid("quiet");
  writeMarketplace(env.dir, "acme", [
    { id: declares, plugin: MARKS(join(env.dir, `${declares}.ran`)), pluginUses: ["embeddings"] },
    { id: silent, plugin: MARKS(join(env.dir, `${silent}.ran`)) },
  ]);

  const refusal = (await installMarketplaceItem("acme", declares).catch((err: unknown) => err)) as ItemOriginRefusedError;
  expect(refusal).toBeInstanceOf(ItemOriginRefusedError);
  expect(refusal.uses).toEqual(["embeddings"]);

  const res = await marketplaceOp(opRequest({ op: "install-item", id: "acme", itemId: declares }));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ itemId: declares, uses: ["embeddings"] });

  const quiet = await marketplaceOp(opRequest({ op: "install-item", id: "acme", itemId: silent }));
  expect(quiet.status).toBe(409);
  expect(await quiet.json()).toMatchObject({ itemId: silent, uses: [] });
  expect(linked(declares) || linked(silent)).toBe(false);
});

test("(i) 062: an item that calls MCP says so — the install 409 carries uses: [\"mcp\"]", async () => {
  const caller = uid("comfy");
  writeMarketplace(env.dir, "acme", [{ id: caller, plugin: MARKS(join(env.dir, `${caller}.ran`)), pluginUses: ["mcp"] }]);

  const res = await marketplaceOp(opRequest({ op: "install-item", id: "acme", itemId: caller }));

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ itemId: caller, uses: ["mcp"] });
  expect(linked(caller)).toBe(false);
});

// ── A method pack's `tools` are code (S3) ──────────────────────────────────
// A descriptor's `tools: { dir, env }` (082) puts the pack's executables on
// `run_command`'s PATH for every run the method governs or whose agent names
// it — code that runs with the user's files, BOS's checkout and its tokens in
// reach. The consent policy asked only about `plugin` and `service`
// (`requiresOriginOptIn(facets, origin)`), so a marketplace pack shipping
// tools and no plugin installed, registered and put its programs on PATH with
// no question asked. Reproduction: (j) below, before the fix, installs without
// a refusal; (k) registers at boot with no consent on record.

function toolsPack(): string {
  const id = uid("tools-pack");
  writeMarketplace(env.dir, "acme", [
    {
      id,
      files: {
        "method/method.json": JSON.stringify({ ...methodPackDescriptor({ packId: id }), tools: { dir: "runtime/bin" } }),
        "method/templates/spec-template.md": "# template\n",
        "method/runtime/bin/fxtool": "#!/bin/sh\necho fx\n",
      },
      catalog: { method: { id, version: "1.0.0", schemaVersion: 1 } },
    },
  ]);
  return id;
}

test("(j) a method pack that ships tools and no plugin is asked about: the 409 says it ships tools; with consent it registers", async () => {
  const id = toolsPack();

  const refusal = (await installMarketplaceItem("acme", id).catch((err: unknown) => err)) as ItemOriginRefusedError;
  expect(refusal, "a pack whose programs go on run_command's PATH is code, and asks").toBeInstanceOf(ItemOriginRefusedError);
  expect(refusal.ships).toEqual(["tools"]);
  expect(refusal.message).toMatch(/executable tools/);
  expect(getMethod(id)).toBeUndefined();
  expect(linked(id)).toBe(false);

  const res = await marketplaceOp(opRequest({ op: "install-item", id: "acme", itemId: id }));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "plugin-consent-required", itemId: id, ships: ["tools"] });

  await installFixtureWithConsent("acme", id);
  expect(optIns()).toContain(id);
  expect(getMethod(id)?.tools?.dir).toBe("runtime/bin");
});

test("(k) an installed tools pack with no consent on record does not register at boot — it asks once, through the Marketplace", async () => {
  const id = toolsPack();
  const { linkAsBefore057 } = await import("./_item-fixture");
  await linkAsBefore057(join(env.dir, "marketplace", "acme", "items", id), id);

  await restart();

  expect(getMethod(id), "its tools would reach run_command's PATH with no consent").toBeUndefined();
  await recordOriginOptIn(id);
  await restart();
  expect(getMethod(id)).toBeDefined();
});
