// Unit tests for src/lib/marketplace/item-manifest.ts — the standalone,
// read-only manifest lookup extracted from marketplace/client.ts specifically
// to break a circular import (item-stores.test.ts covers the discovery side;
// this file covers getItemDisplayName/getItemOriginLabel directly, including
// their fallback paths, which nothing else exercises).
//   npm run test:unit -- tests/specs/item-manifest.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { getItemDisplayName, getItemOriginLabel } from "../../src/lib/marketplace/item-manifest";
import type { InstalledItem } from "../../src/system/items/installed";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

/** The user's own marketplace the items here live in (071: one of
 *  `user-marketplaces/<id>`; an item installed from it is origin "local" with
 *  this marketplaceId — installed.ts deriveItemOrigin). */
const MARKETPLACE = "own";

function fakeItem(overrides: Partial<InstalledItem>): InstalledItem {
  return {
    id: "widget",
    itemPath: "/nonexistent",
    facets: { app: false, service: false, plugin: false, spec: true, hooks: false },
    origin: "local",
    broken: false,
    ...overrides,
  };
}

test("getItemDisplayName falls back to a title-cased id when no manifest exists yet", async () => {
  const { cleanup } = useTestDataDir("item-manifest-no-file");
  try {
    const name = await getItemDisplayName(fakeItem({ id: "my-cool-widget" }));
    expect(name).toBe("My Cool Widget");
  } finally {
    await cleanup();
  }
});

test("getItemDisplayName falls back gracefully on malformed manifest JSON", async () => {
  const { dir, cleanup } = useTestDataDir("item-manifest-malformed");
  try {
    const root = makeMarketplace(dir, MARKETPLACE);
    writeFileSync(join(root, "marketplace.json"), "{ not valid json ][");
    const name = await getItemDisplayName(fakeItem({ id: "widget", marketplaceId: MARKETPLACE }));
    expect(name).toBe("Widget");
  } finally {
    await cleanup();
  }
});

test("getItemDisplayName resolves the real name from an existing manifest", async () => {
  const { dir, cleanup } = useTestDataDir("item-manifest-resolved");
  try {
    const root = makeMarketplace(dir, MARKETPLACE);
    writeFileSync(
      join(root, "marketplace.json"),
      JSON.stringify({
        id: MARKETPLACE,
        name: "My Apps",
        version: "1.0.0",
        items: [{ id: "widget", name: "The Widget", spec: { path: "items/widget/spec", version: "1.0.0" } }],
      }),
    );
    const name = await getItemDisplayName(fakeItem({ id: "widget", marketplaceId: MARKETPLACE }));
    expect(name).toBe("The Widget");
  } finally {
    await cleanup();
  }
});

test("getItemOriginLabel: local origin is always \"local\"", async () => {
  const { cleanup } = useTestDataDir("item-origin-local");
  try {
    expect(await getItemOriginLabel(fakeItem({ origin: "local" }))).toBe("local");
  } finally {
    await cleanup();
  }
});

test("getItemOriginLabel: marketplace origin with no marketplaceId (untrusted-symlink fallback) is \"unknown\", never \"local\"", async () => {
  const { cleanup } = useTestDataDir("item-origin-unknown");
  try {
    expect(await getItemOriginLabel(fakeItem({ origin: "marketplace", marketplaceId: undefined }))).toBe("unknown");
  } finally {
    await cleanup();
  }
});

test("getItemOriginLabel: marketplace origin falls back to the raw id when the marketplace manifest can't be read", async () => {
  const { cleanup } = useTestDataDir("item-origin-unreadable");
  try {
    expect(await getItemOriginLabel(fakeItem({ origin: "marketplace", marketplaceId: "acme" }))).toBe("acme");
  } finally {
    await cleanup();
  }
});

// What an item calls itself (found by 057 row 15). An own item's name came
// from its catalog entry, and that entry was seeded from services/service.json
// or app/app.json only — so an item that is only a plugin listed, everywhere,
// under its title-cased id although plugin/bos-plugin.json names it. And the
// entry is only written when the catalog is next LISTED, so right after an
// install the name was the title-cased id for every item, until someone opened
// the Marketplace.

function writeItem(dir: string, id: string, files: Record<string, unknown>): InstalledItem {
  const root = join(dir, "user-marketplaces", MARKETPLACE);
  if (!existsSync(root)) makeMarketplace(dir, MARKETPLACE);
  const itemPath = join(root, "items", id);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(itemPath, rel, ".."), { recursive: true });
    writeFileSync(join(itemPath, rel), JSON.stringify(content));
  }
  return fakeItem({ id, itemPath, marketplaceId: MARKETPLACE });
}

test("before the catalog lists it, an item is called what its own manifests call it — app, then service, then plugin", async () => {
  const { dir, cleanup } = useTestDataDir("item-manifest-declared");
  try {
    const pluginOnly = writeItem(dir, "status-probe-x", { "plugin/bos-plugin.json": { id: "status-probe-x", name: "Status Probe", version: "1.0.0" } });
    expect(await getItemDisplayName(pluginOnly)).toBe("Status Probe");

    const all = writeItem(dir, "card-viewer", {
      "plugin/bos-plugin.json": { id: "card-viewer", name: "Card Plugin", version: "1.0.0" },
      "services/service.json": { id: "card-viewer", name: "Card Service" },
      "app/app.json": { id: "card-viewer", name: "Card Viewer" },
    });
    expect(await getItemDisplayName(all)).toBe("Card Viewer");
  } finally {
    await cleanup();
  }
});

test("the catalog lists a plugin-only item under its plugin's name, and that entry is what the display reads", async () => {
  const { dir, cleanup } = useTestDataDir("item-manifest-scanned");
  try {
    const item = writeItem(dir, "status-probe-y", { "plugin/bos-plugin.json": { id: "status-probe-y", name: "Status Probe", version: "1.0.0" } });
    const { listCatalog } = await import("../../src/lib/marketplace/client");
    const local = (await listCatalog()).find((m) => m.id === MARKETPLACE);
    expect(local?.items.find((i) => i.id === "status-probe-y")?.name).toBe("Status Probe");
    expect(await getItemDisplayName(item)).toBe("Status Probe");
  } finally {
    await cleanup();
  }
});

test("a curated catalog name wins over what the item's files say", async () => {
  const { dir, cleanup } = useTestDataDir("item-manifest-curated");
  try {
    const item = writeItem(dir, "widget", { "app/app.json": { id: "widget", name: "Raw Widget" } });
    writeFileSync(
      join(dir, "user-marketplaces", MARKETPLACE, "marketplace.json"),
      JSON.stringify({ id: MARKETPLACE, name: "My Apps", version: "1.0.0", items: [{ id: "widget", name: "The Widget", app: { entrypoint: "items/widget/app", runtime: "iframe" } }] }),
    );
    expect(await getItemDisplayName(item)).toBe("The Widget");
  } finally {
    await cleanup();
  }
});
