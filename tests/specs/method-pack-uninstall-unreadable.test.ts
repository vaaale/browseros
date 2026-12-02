// Uninstalling an item unregisters ITS method pack — even when the pack's
// manifest can no longer be read.
//
//   npm run test:unit -- tests/specs/method-pack-uninstall-unreadable.test.ts
//
// The bug (src/lib/marketplace/client.ts, uninstallItem):
//
//     const packId = await readMethodManifest(item.itemPath).then((m) => m.id).catch(() => itemId);
//
// A manifest that could not be read fell back to GUESSING that the pack id is
// the item id. When they differ, the guess unregisters nothing and the real
// pack — its descriptor, agent roots and template mount — stays registered
// after its item is gone, while the uninstall reports success. The registry
// already knows which pack is rooted at `<item>/method`; uninstall asks it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { getMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { uninstallItem } from "../../src/system/items/uninstall";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-pack-uninstall-unreadable");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

/** An installed, registered pack whose id ("fx-pack") differs from its item's ("fx-item"). */
async function installedPack(): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx-item" });
  const manifest = join(pack.itemPath, "method", "method.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), id: "fx-pack" }));
  installPack(env.dir, "fx-item");
  await installMethodPack({ itemId: "fx-item", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  expect(getMethod("fx-pack")).toBeDefined();
  return manifest;
}

test("uninstalling an item unregisters its pack even when the manifest has since been damaged", async () => {
  const manifest = await installedPack();
  writeFileSync(manifest, '{"id": "fx-pack", "label":');

  await uninstallItem("fx-item");

  expect(getMethod("fx-pack")).toBeUndefined();
});

test("uninstalling an item whose pack id differs from the item id unregisters that pack", async () => {
  await installedPack();
  await uninstallItem("fx-item");
  expect(getMethod("fx-pack")).toBeUndefined();
});
