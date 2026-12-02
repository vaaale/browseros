// One uninstall, behind every uninstall button and tool (spec 057 FR-005c;
// design fact 1, §3.5, ADR-6, §8 row 21).
//
//   npm run test:unit -- tests/apps/uninstall-item.test.ts
//
// There were two uninstall paths, and only one unloaded a plugin.
// uninstallMarketplaceItem (the Marketplace) unloaded it; DELETE /api/apps —
// Settings → Apps' app-row Uninstall and Purge, and the agent's app_uninstall
// tool — called uninstallApp, which stopped the service and removed the link
// and never touched the plugin. Uninstalling Role Play from its app row would
// have left its plugin, its routes and its hook sets running until the next
// restart. A third path, `op: "uninstall-plugin"`, had no caller and skipped
// every other step.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, installOwnItem, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { DELETE as appsDelete } from "../../src/app/api/apps/route";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { getPlugin } from "../../src/lib/plugins/registry";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("uninstall-item");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const PLUGIN = `
  sdk.registerRoute(id, "GET", "/hello", async () => new Response("hi"));
  return { activate: async () => { sdk.registerHooks({ id: "turn", hooks: { extendSystemPrompt: async () => undefined } }); } };`;
const APP = { "app/index.html": "<!doctype html><title>x</title>" };
const optInFile = () => join(env.dir, "system", ".method-pack-opt-ins.json");
const optIns = (): string[] => (existsSync(optInFile()) ? (JSON.parse(readFileSync(optInFile(), "utf8")) as string[]) : []);

/** Installed from a marketplace, with consent: app + plugin + hook set. */
async function marketplaceRolePlay(): Promise<string> {
  const id = uid("role-play");
  writeMarketplace(env.dir, "acme", [{ id, plugin: PLUGIN, files: APP, catalog: { app: { entrypoint: `items/${id}/app`, runtime: "iframe" } } }]);
  await installFixtureWithConsent("acme", id);
  expect(matchRoute(id, "GET", "/hello")).toBeDefined();
  return id;
}

function remove(id: string, query = ""): Promise<Response> {
  return appsDelete(new NextRequest(`http://bos.test/api/apps?id=${id}${query}`, { method: "DELETE" }));
}

test("uninstalling from an app row (DELETE /api/apps) unloads the plugin and its hook sets, and forgets the consent", async () => {
  const id = await marketplaceRolePlay();

  const res = await remove(id);

  expect(res.status).toBe(200);
  expect(matchRoute(id, "GET", "/hello"), "its routes stop answering").toBeUndefined();
  expect(getPlugin(`${id}:turn`), "its hook set is gone").toBeUndefined();
  expect(optIns()).not.toContain(id);
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
});

test("purging the user's own item unloads its plugin too, then deletes its folder", async () => {
  const id = uid("own-app");
  await installOwnItem({ id, plugin: PLUGIN, files: APP });
  expect(matchRoute(id, "GET", "/hello")).toBeDefined();

  const res = await remove(id, "&purge=1");

  expect(res.status).toBe(200);
  expect(matchRoute(id, "GET", "/hello")).toBeUndefined();
  expect(getPlugin(`${id}:turn`)).toBeUndefined();
  expect(existsSync(join(env.dir, "user-apps", "items", id))).toBe(false);
});

test("the Marketplace's uninstall does the same", async () => {
  const id = await marketplaceRolePlay();

  const res = await marketplaceOp(
    new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "uninstall-item", itemId: id }) }),
  );

  expect(res.status).toBe(200);
  expect(matchRoute(id, "GET", "/hello")).toBeUndefined();
  expect(getPlugin(`${id}:turn`)).toBeUndefined();
  expect(optIns()).not.toContain(id);
});

test("the plugin-only uninstall op, which skipped every other step, is gone", async () => {
  const res = await marketplaceOp(
    new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "uninstall-plugin", id: "anything" }) }),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/unknown op/);
});
