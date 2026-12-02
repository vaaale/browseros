// The item store reports what it cannot read, and an uninstall says what went
// wrong instead of keeping it to itself (055 D-5, FR-008/FR-016; design §3.5).
//
//   npm run test:unit -- tests/apps/apps-store-errors.test.ts
//
// src/lib/apps/store.ts sat in the lint BASELINE and swallowed:
//   - a malformed app.json was "treated as metadata-less" (`catch {}`), so a
//     damaged item listed under a guessed name, granted capabilities against
//     "declares nothing", and installed from a marketplace as if fine;
//   - a malformed service.json fell back to a prettified id;
//   - uninstall's service cascade went to console.error only, and every caller
//     dropped it — Settings → Apps, the marketplace, the agent's app_uninstall.
//
// Driven through the paths the product uses: the listing, the capabilities
// route, DELETE /api/apps, and the marketplace install/uninstall functions the
// /api/marketplace route calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { registerClone, resetItemPlugins } from "./_item-fixture";
import { listInstalledApps, listInstalledManifests } from "../../src/lib/apps/store";
import { GET as capabilitiesGet } from "../../src/app/api/apps/[id]/capabilities/route";
import { DELETE as appsDelete } from "../../src/app/api/apps/route";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { uninstallItem } from "../../src/system/items/uninstall";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import { captureLogs } from "../_capture-logs";
import type { ServiceManifest } from "../../src/core/service/types";


let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("apps-store-errors");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

/** An item the user owns (user-apps/items/<id>), installed by its one link. */
function localItem(id: string, files: Record<string, string>): string {
  const dir = join(env.dir, "user-apps", "items", id);
  write(dir, files);
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(dir, join(env.dir, "system", id));
  return dir;
}

const GOOD_APP = (id: string) => ({ "app/app.json": JSON.stringify({ id, name: "Good" }), "app/index.html": "<p>ok</p>" });

test("a damaged app.json leaves that item out of the listings, logged with its cause, and the others still list", async () => {
  localItem("good-app", GOOD_APP("good-app"));
  localItem("bad-app", { "app/app.json": "{not json", "app/index.html": "<p>x</p>" });

  const { result, records } = await captureLogs(() => listInstalledApps());
  expect(result.map((a) => a.id)).toEqual(["good-app"]);
  const report = records.find((r) => r.level === "error" && r.component === "apps.store");
  expect(report?.msg).toContain("bad-app");
  expect(JSON.stringify(report?.err)).toContain("app.json");

  const manifests = await captureLogs(() => listInstalledManifests());
  expect(manifests.result.map((a) => a.id)).toEqual(["good-app"]);
});

test("a damaged service.json is named, not replaced by a guessed name", async () => {
  localItem("bad-service", { "app/index.html": "<p>x</p>", "services/service.json": "{nope" });
  const { result, records } = await captureLogs(() => listInstalledApps());
  expect(result.map((a) => a.id)).toEqual([]);
  const report = records.find((r) => r.level === "error" && r.component === "apps.store");
  expect(JSON.stringify(report?.err)).toContain("service.json");
});

test("the capabilities route fails with the cause on a damaged app.json, instead of reading 'declares nothing'", async () => {
  localItem("bad-caps", { "app/app.json": "{bad", "app/index.html": "<p>x</p>" });
  await expect(
    capabilitiesGet(new NextRequest("http://bos.test/api/apps/bad-caps/capabilities"), { params: Promise.resolve({ id: "bad-caps" }) }),
  ).rejects.toThrow(/app\.json/);
});

test("a failing service cascade comes back from DELETE /api/apps as a warning, and the app is still removed", async () => {
  const id = "svc-app";
  const dir = localItem(id, {
    ...GOOD_APP(id),
    "services/service.json": JSON.stringify({ id, name: "Svc", version: "0.0.0", entry: "index.js" }),
  });
  // A running service whose worker refuses to be told to stop.
  serviceRegistry().registerInstalled(id, { id, name: "Svc", version: "0.0.0", entry: "index.js" } as unknown as ServiceManifest, dir);
  const def = serviceRegistry().getService(id)!;
  def.worker = { postMessage: () => { throw new Error("worker gone"); } } as unknown as typeof def.worker;
  serviceRegistry().setState(id, "running");
  try {
    const res = await appsDelete(new NextRequest(`http://bos.test/api/apps?id=${id}`, { method: "DELETE" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings?.join("\n")).toMatch(/svc-app[\s\S]*worker gone/);
    expect(existsSync(join(env.dir, "system", id))).toBe(false);
  } finally {
    serviceRegistry().unregisterInstalled(id);
  }
});

/** A marketplace clone ("acme") with one item, registered in marketplace.json. */
function marketplaceItem(id: string, files: Record<string, string>, entry: Record<string, unknown>): string {
  const root = join(env.dir, "marketplace", "acme");
  const dir = join(root, "items", id);
  write(dir, files);
  writeFileSync(
    join(root, "marketplace.json"),
    JSON.stringify({ id: "acme", name: "Acme", version: "0.1.0", items: [{ id, name: id, ...entry }] }),
  );
  registerClone(env.dir, "acme");
  return dir;
}

test("a marketplace install of an item with a damaged app.json fails naming it, and links nothing", async () => {
  const id = "bad-market-app";
  marketplaceItem(id, { "app/app.json": "{bad", "app/index.html": "<p>x</p>" }, { app: { entrypoint: `items/${id}/app`, runtime: "iframe" } });
  await expect(installMarketplaceItem("acme", id)).rejects.toThrow(/app\.json/);
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
});

// Since 057 the one uninstall (src/system/items/uninstall.ts) does not read the
// item's app.json at all — under 035 an app is served through the item link and
// has nothing of its own to remove — so a damaged one cannot block it, and there
// is nothing about it to warn.
test("uninstalling a plugin item whose app.json is damaged completes and removes the link", async () => {
  const id = "plugin-bad-app";
  const dir = marketplaceItem(
    id,
    {
      "plugin/bos-plugin.json": JSON.stringify({ id, name: id, version: "0.0.0", entry: "index.js" }),
      "plugin/index.js": "module.exports = function () { return { activate: async () => {}, deactivate: async () => {} }; };\n",
      "app/app.json": "{bad",
      "app/index.html": "<p>x</p>",
    },
    { integration: {} },
  );
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(dir, join(env.dir, "system", id));
  await loadAllPlugins();

  const result = await uninstallItem(id);
  expect(existsSync(join(env.dir, "system", id))).toBe(false);
  expect(result.warnings).toEqual([]);
});
