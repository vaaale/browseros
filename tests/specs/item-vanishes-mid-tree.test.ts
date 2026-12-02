// An item uninstalled while Build Studio's tree is being read does not take the
// whole tree down (found by 057 T059: e2e/037's tree failed with "Unknown spec
// store "item-e2e-039-tool-svc"" while e2e/039 tore its item down).
//
//   npm run test:unit -- tests/specs/item-vanishes-mid-tree.test.ts
//
// specTree lists the stores once, then reads each item store's files by its
// id — and every read looks the id up in a fresh listing:
//
//   const store = (await getStore(storeId)) ?? ...;
//   if (!store) throw new Error(`Unknown spec store "${storeId}". …`);
//
// An item removed between the two (an uninstall, a purge, another window)
// failed the whole tree, for every store, until the next refresh. Here the
// item is removed right after the items folder was listed, every time.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fsp, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { listSpecifications, specTree } from "../../src/lib/specs/pipeline";

/** 071: items live in one of the user's marketplaces, user-marketplaces/<id>. */
function layOutItem(dataDir: string, marketplace: string, id: string): string {
  const itemPath = join(marketplace, "items", id);
  mkdirSync(join(itemPath, "spec"), { recursive: true });
  writeFileSync(join(itemPath, "spec", "spec.md"), `# ${id}\n`);
  mkdirSync(join(dataDir, "system"), { recursive: true });
  symlinkSync(itemPath, join(dataDir, "system", id));
  return itemPath;
}

for (const [what, read] of [
  ["the tree", async () => (await specTree()).map((g) => g.name)],
  ["the specification list", async () => (await listSpecifications()).map((s) => s.id.split("/")[0])],
] as const) test(`an item removed while ${what} is read is left out; the rest loads`, async () => {
  const { dir, cleanup } = useTestDataDir("item-vanishes-mid-tree");
  const realReaddir = fsp.readdir;
  try {
    const marketplace = makeMarketplace(dir, "own");
    layOutItem(dir, marketplace, "keeper");
    const doomed = layOutItem(dir, marketplace, "doomed");
    const itemsDir = join(marketplace, "items");
    let removed = false;
    fsp.readdir = (async (...args: Parameters<typeof realReaddir>) => {
      const out = await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
      if (!removed && String(args[0]) === itemsDir) {
        removed = true;
        rmSync(join(dir, "system", "doomed"), { force: true });
        rmSync(doomed, { recursive: true, force: true });
      }
      return out;
    }) as typeof realReaddir;

    const ids = await read();
    expect(removed).toBe(true);
    expect(ids).toContain("item-keeper");
    expect(ids).not.toContain("item-doomed");
  } finally {
    fsp.readdir = realReaddir;
    await cleanup();
  }
});
