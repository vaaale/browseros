// A unit carries its App Target, and any disagreement with where its work lands (089 FR-006).
//
//   npm run test:unit -- tests/specs/app-target-listing.test.ts
//
// Build Studio shows the disagreement in the unit's header, so the listing it
// reads — listSpecifications, with the active feature branch — has to carry it:
// the unit's home from its store (an app's own spec store, or BOS's), the
// branch's scope from branch-scopes.json.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { getSpecification, listSpecifications } from "../../src/lib/specs/pipeline";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

const CORE_BRANCH = "bos/testfixture-app-target";
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("app-target-listing");
  await ensureStores();
});
test.afterEach(async () => env.cleanup());

function bosUnit(id: string, target: string): void {
  const dir = join(specsRoot(), "user-specs", "apps", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(specsRoot(), "user-specs", "apps", "project.json"), JSON.stringify({ label: "Apps" }));
  writeFileSync(join(dir, "spec.md"), `# ${id}\n\n**App Target**: ${target}\n`);
}

function appUnit(itemId: string, target: string): void {
  const root = join(env.dir, "user-marketplaces", "own");
  if (!existsSync(root)) makeMarketplace(env.dir, "own");
  const item = join(root, "items", itemId);
  mkdirSync(join(item, "spec"), { recursive: true });
  writeFileSync(join(item, "spec", "spec.md"), `# ${itemId}\n\n**App Target**: ${target}\n`);
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", itemId));
}

async function unit(path: string, branch?: string) {
  const all = await listSpecifications(branch);
  const s = all.find((u) => u.path === path);
  expect(s, `${path} among ${all.map((u) => u.path).join(", ")}`).toBeDefined();
  return s!;
}

test("a unit carries its App Target; one in agreement with its home carries no mismatch", async () => {
  bosUnit("001-search", "builtin-app");
  const s = await unit("user-specs/apps/001-search");
  expect(s.appTarget).toEqual({ value: "builtin-app" });
});

test("an app's spec written into user-specs carries the mismatch, naming the store", async () => {
  bosUnit("002-movie", "marketplace-item");
  const s = await unit("user-specs/apps/002-movie");
  expect(s.appTarget?.value).toBe("marketplace-item");
  expect(s.appTarget?.mismatch?.why).toMatch(/user-specs/);
});

test("a BOS target in an app's own spec store carries the mismatch, naming the app", async () => {
  appUnit("movie-studio", "bos-core");
  const s = await unit("item-movie-studio");
  expect(s.appTarget?.mismatch?.why).toMatch(/movie-studio/);
});

test("the branch the listing is asked for is checked through its recorded scope", async () => {
  appUnit("movie-studio", "marketplace-item");
  await setBranchScope(CORE_BRANCH, { kind: "bos-core" });
  expect((await unit("item-movie-studio")).appTarget?.mismatch, "no branch: the home agrees").toBeUndefined();
  const s = await unit("item-movie-studio", CORE_BRANCH);
  expect(s.appTarget?.mismatch?.why).toMatch(new RegExp(CORE_BRANCH));
});

test("no App Target line, or n/a, carries nothing", async () => {
  bosUnit("003-plain", "n/a");
  expect((await unit("user-specs/apps/003-plain")).appTarget).toBeUndefined();
});

test("a single unit read by id gets the home check too", async () => {
  bosUnit("002-movie", "marketplace-item");
  const s = await getSpecification("user-specs/apps/002-movie");
  expect(s?.appTarget?.mismatch?.why).toMatch(/user-specs/);
});
