// Installing an app grants what the USER gave it, not what its manifest asks
// for (035: "a grant is something BOS gives, not something an item claims").
//
//   npm run test:unit -- tests/apps/install-grants.test.ts
//
// REPRODUCTION. src/system/items/capabilities.ts read the grants as
//
//     export async function resolveCapabilities(id, fromManifest) {
//       const owned = await readCapabilities(id);
//       if (owned) return owned;
//       if (fromManifest && fromManifest.length > 0) {
//         await writeCapabilities(id, fromManifest)…   // "pre-035 migration"
//         return fromManifest;
//       }
//     }
//
// and every read of an app (the listing, its page route, the install itself
// through installItemApp → readApp) went through it. So an app from ANY
// marketplace was granted every capability its own app.json declared the
// first time BOS looked at it — no dialog, no Settings toggle — including the
// declaration-gated `assistant`, `plugin` and `voice`, whose gate ("grantable
// only when declared") was therefore no gate at all on a fresh install. And
// the grants file outlived an uninstall that revoked the item's consent, so a
// reinstall (possibly of different code) inherited the old grants.
//
// The contract now: an install decides the grants, once. An app from a
// third-party marketplace starts with none; what it declares is listed in the
// install consent dialog (the one 409 `plugin-consent-required` question) and
// granted only when the user confirms with `trust`. The user's own items are
// granted what they declare, at install. A read never writes a grant. The
// uninstall removes the grants with the consent.
//
// Driven through the paths the product uses: POST /api/marketplace (the
// Marketplace's Install and "Trust and install"), installItem (app_build /
// app_install), the capabilities route (Settings → Apps) and the one uninstall.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { GET as capabilitiesGet, PUT as capabilitiesPut } from "../../src/app/api/apps/[id]/capabilities/route";
import { uninstallItem } from "../../src/system/items/uninstall";
import { readAppGrants } from "../../src/lib/apps/store";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("install-grants");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
const grantsFile = (id: string) => join(env.dir, "system", "config", id, "capabilities.json");
const grantsOnDisk = (id: string): unknown => (existsSync(grantsFile(id)) ? (JSON.parse(readFileSync(grantsFile(id), "utf8")) as { capabilities: unknown }).capabilities : undefined);
const linked = (id: string) => existsSync(join(env.dir, "system", id));

const APP_HTML = "<!doctype html><title>t</title>";

/** A third-party marketplace app — no server code — declaring `capabilities`. */
function thirdPartyApp(id: string, capabilities: string[], extra: { plugin?: string } = {}) {
  writeMarketplace(env.dir, "acme", [
    {
      id,
      ...(extra.plugin !== undefined ? { plugin: extra.plugin } : {}),
      files: {
        "app/index.html": APP_HTML,
        "app/app.json": JSON.stringify({ id, name: id, capabilities }),
      },
      catalog: {
        app: { entrypoint: `items/${id}/app`, runtime: "iframe" },
        ...(extra.plugin !== undefined ? { serverPlugin: { entrypoint: `items/${id}/plugin`, version: "1.0.0" } } : {}),
      },
    },
  ]);
}

function op(body: Record<string, unknown>): Promise<Response> {
  return marketplaceOp(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
}

async function approveInstall(id: string, question?: Response): Promise<Response> {
  const body = { op: "install-item", id: "acme", itemId: id };
  const asked = question ?? await op(body);
  expect(asked.status, await asked.clone().text()).toBe(409);
  const { commit } = await asked.json();
  return op({ ...body, trust: true, commit });
}

async function granted(id: string): Promise<{ capabilities: string[]; declared: string[] }> {
  const res = await capabilitiesGet(new NextRequest(`http://bos.test/api/apps/${id}/capabilities`), { params: Promise.resolve({ id }) });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { capabilities: string[]; declared: string[] };
}

test("a third-party app that declares capabilities is asked about, even with no server code; nothing is linked or granted until the user confirms", async () => {
  const id = uid("viewer");
  thirdPartyApp(id, ["fs:read", "assistant"]);

  const res = await op({ op: "install-item", id: "acme", itemId: id });
  expect(res.status, "the install must ask, not grant").toBe(409);
  expect(await res.clone().json()).toMatchObject({ code: "plugin-consent-required", itemId: id, marketplaceId: "acme", ships: [], capabilities: ["fs:read", "assistant"] });
  expect(linked(id)).toBe(false);
  expect(grantsOnDisk(id)).toBeUndefined();

  const trusted = await approveInstall(id, res);
  expect(trusted.status, await trusted.clone().text()).toBe(200);
  expect(grantsOnDisk(id)).toEqual(["fs:read", "assistant"]);
  expect((await granted(id)).capabilities).toEqual(["fs:read", "assistant"]);
});

test("the question for an item with server code names its declared capabilities too", async () => {
  const id = uid("talker");
  thirdPartyApp(id, ["plugin"], { plugin: "  return { activate: async () => {} };" });

  const res = await op({ op: "install-item", id: "acme", itemId: id });
  expect(res.status).toBe(409);
  expect(await res.clone().json()).toMatchObject({ code: "plugin-consent-required", ships: ["plugin"], capabilities: ["plugin"] });

  expect((await approveInstall(id, res)).status).toBe(200);
  expect(grantsOnDisk(id)).toEqual(["plugin"]);
});

test("a third-party app that declares nothing installs without a question, granted nothing", async () => {
  const id = uid("plain");
  thirdPartyApp(id, []);
  expect((await op({ op: "install-item", id: "acme", itemId: id })).status).toBe(200);
  expect(grantsOnDisk(id)).toEqual([]);
});

test("a fresh install decides the grants: a grants file left behind by an earlier uninstall is not inherited", async () => {
  const id = uid("stale");
  thirdPartyApp(id, []);
  // What an uninstall before this fix left behind: the old install's grants.
  mkdirSync(join(env.dir, "system", "config", id), { recursive: true });
  writeFileSync(grantsFile(id), JSON.stringify({ capabilities: ["fs:write", "assistant"] }));

  expect((await op({ op: "install-item", id: "acme", itemId: id })).status).toBe(200);
  expect((await granted(id)).capabilities).toEqual([]);
});

test("reading an app never grants what its manifest declares", async () => {
  const id = uid("grown");
  // Installed with consent as a plugin-only item; then its marketplace's next
  // commit adds an app that declares capabilities — the clone is updated in
  // place, as `git pull` (or a sync) does, with no install in between.
  writeMarketplace(env.dir, "acme", [{ id, plugin: "  return { activate: async () => {} };" }]);
  expect((await approveInstall(id)).status).toBe(200);
  thirdPartyApp(id, ["fs:write", "voice"], { plugin: "  return { activate: async () => {} };" });

  expect((await granted(id)).capabilities).toEqual([]);
  expect(await readAppGrants(id)).toEqual([]);
  expect(grantsOnDisk(id), "a read wrote a grant").toBeUndefined();
});

test("the user's own app is granted what it declares, written at install — not on a later read", async () => {
  const id = uid("mine");
  await installOwnItem({ id, files: { "app/index.html": APP_HTML, "app/app.json": JSON.stringify({ id, name: id, capabilities: ["storage", "assistant"] }) } });
  expect(grantsOnDisk(id)).toEqual(["storage", "assistant"]);
});

test("a rebuild of the user's own app keeps the grants the user set", async () => {
  const id = uid("rebuilt");
  const files = { "app/index.html": APP_HTML, "app/app.json": JSON.stringify({ id, name: id, capabilities: ["storage"] }) };
  await installOwnItem({ id, files });
  const put = await capabilitiesPut(new NextRequest(`http://bos.test/api/apps/${id}/capabilities`, { method: "PUT", body: JSON.stringify({ capabilities: ["notify"] }) }), { params: Promise.resolve({ id }) });
  expect(put.status).toBe(200);

  await installOwnItem({ id, files });
  expect(grantsOnDisk(id)).toEqual(["notify"]);
});

test("uninstall removes the grants with the consent, so a reinstall asks again", async () => {
  const id = uid("gone");
  thirdPartyApp(id, ["notify"]);
  expect((await approveInstall(id)).status).toBe(200);
  expect(grantsOnDisk(id)).toEqual(["notify"]);

  await uninstallItem(id);
  expect(grantsOnDisk(id)).toBeUndefined();

  const again = await op({ op: "install-item", id: "acme", itemId: id });
  expect(again.status).toBe(409);
  expect(grantsOnDisk(id)).toBeUndefined();
});
