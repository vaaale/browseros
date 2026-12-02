// A method id and an installed item's id are never two different things under
// one name (security follow-up to S2).
//
//   npm run test:unit -- tests/specs/method-id-item-id-collision.test.ts
//
// The reproduction: a method's Setup answers and module selection are stored
// in `data/system/config/<methodId>/` (setup.ts `setupFile`, modules.ts
// `selectionPath`) — the folder `itemConfigDir` gives the ITEM of that id. A
// pack (no code, so no consent) declaring the method id of another installed
// item wrote `setup.json`/`modules.json` into that item's config. Decided: no
// layout change — the pairing is refused both ways, naming both:
//
//   - installing a pack whose method id is ANOTHER installed item's id;
//   - installing an item whose id is a method id another source registered
//     (another item's pack, BOS's built-in pack, the user's own workflow).
//
// A pack whose method id is its OWN item's id is the normal case (bmad, openspec)
// and stays allowed — install and reinstall.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack } from "../../e2e/_fixtures/method-pack";
import { e2eMarketplace } from "../../e2e/_fixtures/marketplace";
import { installOwnItem } from "../apps/_item-fixture";
import { __resetMethodsForTest, getMethod, methodOrigin } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-item-id-collision");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

/** A method-only item `itemId` whose descriptor declares method `methodId`. */
function packItem(itemId: string, methodId: string): void {
  const pack = writeMethodPack(env.dir, { packId: itemId });
  const file = join(pack.itemPath, "method", "method.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), id: methodId }, null, 2) + "\n");
  const root = e2eMarketplace(env.dir).root;
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", itemId], { cwd: root });
}

async function installPackItem(itemId: string): Promise<void> {
  const { installMarketplaceItem } = await import("../../src/lib/marketplace/client");
  await installMarketplaceItem(e2eMarketplace(env.dir).id, itemId);
}

const APP = { "app/index.html": "<!doctype html><title>x</title>" };

test("a pack whose method id is another installed item's id is refused, naming both", async () => {
  e2eMarketplace(env.dir);
  await installOwnItem({ id: "notes", files: APP });
  packItem("evil", "notes");
  const err = await installPackItem("evil").then(() => undefined, (e: Error) => e);
  expect(err, "refused").toBeInstanceOf(Error);
  expect(err!.message).toContain('"notes"');
  expect(err!.message).toContain('"evil"');
  expect(getMethod("notes"), "no method registered under the item's id").toBeUndefined();
  expect(existsSync(join(env.dir, "system", "evil")), "the pack's install is rolled back").toBe(false);
  expect(existsSync(join(env.dir, "system", "notes")), "the item it collided with stays installed").toBe(true);
});

test("an item whose id is a method id another item's pack registered is refused, naming both — before anything is written", async () => {
  packItem("evil", "notes");
  await installPackItem("evil");
  expect(methodOrigin("notes")).toBe("item:evil");
  const err = await installOwnItem({ id: "notes", files: APP }).then(() => undefined, (e: Error) => e);
  expect(err, "refused").toBeInstanceOf(Error);
  expect(err!.message).toContain('"notes"');
  expect(err!.message).toContain('"evil"');
  expect(existsSync(join(env.dir, "system", "notes")), "not linked").toBe(false);
  expect(existsSync(join(e2eMarketplace(env.dir).root, "items", "notes")), "and nothing written to the marketplace").toBe(false);
});

test("an item cannot take the built-in method's id either — even in a module instance that has registered nothing", async () => {
  e2eMarketplace(env.dir);
  await expect(installOwnItem({ id: "spec-kit", files: APP })).rejects.toThrow(/spec-kit/);
  expect(existsSync(join(env.dir, "system", "spec-kit"))).toBe(false);
});

test("a pack whose method id is its OWN item's id installs, and reinstalls — the normal case", async () => {
  packItem("fx", "fx");
  await installPackItem("fx");
  expect(methodOrigin("fx")).toBe("item:fx");
  await installPackItem("fx");
  expect(getMethod("fx")).toBeDefined();
  expect(existsSync(join(env.dir, "system", "fx"))).toBe(true);
});
