// A third-party item's page is sandboxed by the SERVER, not only by the frame
// BOS draws around it.
//
//   npm run test:unit -- tests/apps/app-page-sandbox.test.ts
//
// The reproduction. A marketplace app runs in BOS's window in an iframe sandboxed
// without `allow-same-origin` (IframeApp.tsx) — an opaque origin, so it cannot
// reach BOS's own origin. But that sandbox is an attribute of BOS's iframe. Open
// the same URL any other way — Settings → Services → "Open App"
// (`window.open("/apps/<id>/")`, ServiceCard.tsx), a typed URL, a link — and
// src/app/apps/[...slug]/route.ts served it with no sandbox at all: the
// item's code ran AT BOS'S ORIGIN, with every /api route, the user's session and
// BOS's own localStorage. The same held for a plugin-served app's page
// (/api/plugin/<id>/<appUrl>) and for a service's `configApp` page
// (/api/services/<id>/config-app), which Settings framed same-origin with no
// sandbox attribute.
//
// The fix answers every response of those routes for a third-party item with
// `Content-Security-Policy: sandbox <the frame's own tokens>` — a sandbox the
// document carries however it is opened. The user's own items keep their trust.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir, resetServiceSingletons } from "../services/_test-env";
import { installFixtureWithConsent, installOwnItem, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { installItemLink } from "../../src/system/marketplace/install/symlinkManager";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import { GET as appPage } from "../../src/app/apps/[...slug]/route";
import { GET as pluginGet } from "../../src/app/api/plugin/[pluginId]/[...path]/route";
import { GET as configAppGet } from "../../src/app/api/services/[id]/config-app/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("app-page-sandbox");
  resetServiceSingletons();
});
test.afterEach(async () => {
  await resetItemPlugins();
  resetServiceSingletons();
  await env.cleanup();
});

/** What a third-party page must carry: the opaque-origin frame's own tokens, and no `allow-same-origin`. */
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups";

const HTML = "<!doctype html><html><head></head><body><script src='main.js'></script></body></html>";

const page = (id: string, rel: string[] = []) =>
  appPage(new Request(`http://bos.test/apps/${id}/${rel.join("/")}`), { params: Promise.resolve({ slug: [id, ...rel] }) });

function marketplaceApp(id: string) {
  writeMarketplace(env.dir, "acme", [
    { id, files: { "app/index.html": HTML, "app/main.js": "console.log(1)" }, catalog: { app: { entrypoint: `items/${id}/app`, runtime: "iframe" } } },
  ]);
  return installMarketplaceItem("acme", id);
}

test("a marketplace app's page is sandboxed however it is opened — the page and every file it loads", async () => {
  await marketplaceApp("lunar");

  const html = await page("lunar");
  expect(html.status).toBe(200);
  expect(html.headers.get("content-security-policy")).toBe(SANDBOX);

  const script = await page("lunar", ["main.js"]);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-security-policy")).toBe(SANDBOX);
});

test("the user's own app keeps its same-origin trust: no sandbox header", async () => {
  await installOwnItem({ id: "own-app", files: { "app/index.html": HTML, "app/main.js": "console.log(1)" } });

  const html = await page("own-app");
  expect(html.status).toBe(200);
  expect(html.headers.get("content-security-policy")).toBeNull();
});

const PLUGIN_SERVED = `
  sdk.registerRoute(id, "GET", "/app", async () => new Response("<p>plugin page</p>", { headers: { "content-type": "text/html" } }));
  sdk.registerRoute(id, "GET", "/data", async () => Response.json({ ok: true }));
  return { activate: async () => {} };`;

const pluginPage = (id: string, path: string) =>
  pluginGet(new NextRequest(`http://bos.test/api/plugin/${id}/${path}`, { headers: { "sec-fetch-site": "none" } }), {
    params: Promise.resolve({ pluginId: id, path: path.split("/") }),
  });

test("a marketplace item's plugin-served page is sandboxed too, and so is every other answer of its plugin", async () => {
  const id = "plugin-app";
  writeMarketplace(env.dir, "acme", [
    {
      id,
      plugin: PLUGIN_SERVED,
      files: { "app/app.json": JSON.stringify({ name: id, appUrl: `/api/plugin/${id}/app` }) },
      catalog: { app: { entrypoint: `items/${id}/app`, runtime: "plugin-served" }, serverPlugin: { entrypoint: `items/${id}/plugin`, version: "1.0.0" } },
    },
  ]);
  await installFixtureWithConsent("acme", id);

  const html = await pluginPage(id, "app");
  expect(html.status).toBe(200);
  expect(await html.text()).toBe("<p>plugin page</p>");
  expect(html.headers.get("content-security-policy")).toBe(SANDBOX);
  expect((await pluginPage(id, "data")).headers.get("content-security-policy")).toBe(SANDBOX);
});

test("the user's own plugin-served page is not sandboxed", async () => {
  const id = "own-plugin-app";
  await installOwnItem({ id, plugin: PLUGIN_SERVED, files: { "app/app.json": JSON.stringify({ name: id, appUrl: `/api/plugin/${id}/app` }) } });

  const html = await pluginPage(id, "app");
  expect(html.status).toBe(200);
  expect(html.headers.get("content-security-policy")).toBeNull();
});

/** An item with a service that declares its own Settings page. Linked, not
 *  installed: the subject is the page's header, and a marketplace install of a
 *  service would start it. */
async function serviceWithConfigApp(id: string, where: "marketplace" | "own") {
  const files = {
    "services/service.json": JSON.stringify({ id, name: id, version: "1.0.0", entry: "index.js", settingsRegistration: { label: id, configApp: "templates/config.html" } }),
    "services/index.js": "",
    "templates/config.html": "<p>config</p>",
  };
  const dir =
    where === "marketplace"
      ? join(writeMarketplace(env.dir, "acme", [{ id, files }]), "items", id)
      : (await installOwnItem({ id, files }), "");
  if (where === "marketplace") await installItemLink(dir, id);
  await serviceRegistry().discoverServices();
}

const configApp = (id: string) =>
  configAppGet(new NextRequest(`http://bos.test/api/services/${id}/config-app`), { params: Promise.resolve({ id }) });

test("a marketplace service's configApp page is sandboxed", async () => {
  await serviceWithConfigApp("svc-cfg", "marketplace");

  const res = await configApp("svc-cfg");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("<p>config</p>");
  expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
});

test("the user's own service's configApp page is not", async () => {
  await serviceWithConfigApp("own-svc-cfg", "own");

  const res = await configApp("own-svc-cfg");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toBeNull();
});
