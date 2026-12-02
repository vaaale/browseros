// Which writable marketplaces exist — BOS's half of the contract (071, FR-002).
//
//   npm run test:unit -- tests/apps/writable-contract.test.ts
//
// `data/user-apps` used to be THE one place the user's own items lived, and
// every consumer hardcoded it (LOCAL_MARKETPLACE_ID and three copies of it,
// APPS_REPO, `path.join(dataDir(), "user-apps")` at each call site). 071 makes
// it any number of repositories under `user-marketplaces/<id>/`, found by
// scanning the folder — no registry file (the 050 rule). This pins the answer
// BOS gives; tests/supervisor/marketplaces.test.mjs pins the Supervisor's twin
// against the SAME fixture (tests/fixtures/user-marketplaces.mjs).
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces, EXPECTED } from "../fixtures/user-marketplaces.mjs";
import {
  listWritableMarketplaces,
  getWritableMarketplace,
  marketplaceOfItem,
  isSafeMarketplaceId,
} from "../../src/lib/marketplace/writable";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("writable-contract");
});
test.afterEach(() => env.cleanup());

test("every directory is listed — an unusable one with its reason, never hidden", async () => {
  buildUserMarketplaces(env.dir);
  const all = await listWritableMarketplaces();
  expect(all.map((m) => m.id)).toEqual(EXPECTED.ids);
  expect(all.filter((m) => m.isRepo).map((m) => m.id)).toEqual(EXPECTED.usable);
  for (const m of all) expect(m.label, m.id).toBe(EXPECTED.labels[m.id as keyof typeof EXPECTED.labels]);
  expect(all.find((m) => m.id === "not-a-repo")?.error).toMatch(/not a git repository/);
  expect(all.find((m) => m.id === "broken-manifest")?.error).toMatch(/marketplace\.json/);
  expect(all.find((m) => m.id === "alex-apps")?.error).toBeUndefined();
});

test("no folder at all is no marketplaces, not an error", async () => {
  expect(await listWritableMarketplaces()).toEqual([]);
});

test("an item's marketplace is wherever it lives — and only a repository can hold one", async () => {
  buildUserMarketplaces(env.dir);
  for (const [item, mk] of Object.entries(EXPECTED.items)) {
    expect((await marketplaceOfItem(item))?.id, item).toBe(mk);
  }
  expect(await marketplaceOfItem("nope")).toBeNull();
  // `not-a-repo/items/stray` exists on disk, but nothing there can be committed.
  expect(await marketplaceOfItem("stray")).toBeNull();
});

test("getWritableMarketplace names the known ids when asked for one that does not exist", async () => {
  buildUserMarketplaces(env.dir);
  expect((await getWritableMarketplace("team-apps")).label).toBe("Team apps");
  await expect(getWritableMarketplace("ghost")).rejects.toThrow(/alex-apps.*team-apps/);
});

test("a marketplace id is one safe path segment", () => {
  expect(isSafeMarketplaceId("team-apps")).toBe(true);
  for (const bad of ["", ".", "..", ".hidden", "a/b", "../x", "a b"]) expect(isSafeMarketplaceId(bad), bad).toBe(false);
});
