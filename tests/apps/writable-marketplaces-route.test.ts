// The choices the branch card offers for a new app are the user's marketplaces
// that can hold one — read from the server, with how many items each has
// (071, FR-031; mockup screen 1).
//
//   npm run test:unit -- tests/apps/writable-marketplaces-route.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { GET } from "../../src/app/api/marketplace/writable/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("writable-marketplaces-route");
});
test.afterEach(() => env.cleanup());

test("lists the repositories an app can be created in, with their names and item counts — not a folder that cannot hold one", async () => {
  buildUserMarketplaces(env.dir);
  const body = (await (await GET(new Request("http://bos.test/api/marketplace/writable"))).json()) as { marketplaces: Array<{ id: string; label: string; itemCount: number }> };
  expect(body.marketplaces).toEqual([
    { id: "alex-apps", label: "Alex's apps", itemCount: 2 },
    { id: "broken-manifest", label: "broken-manifest", itemCount: 0 },
    { id: "team-apps", label: "Team apps", itemCount: 1 },
  ]);
});

test("none is an empty list, not an error", async () => {
  expect(((await (await GET(new Request("http://bos.test/api/marketplace/writable"))).json()) as { marketplaces: unknown[] }).marketplaces).toEqual([]);
});

test("asked about an item, it says where the item lives; asked about a branch, which marketplace it is tied to", async () => {
  buildUserMarketplaces(env.dir);
  const { setBranchScope } = await import("../../src/lib/specs/branch-scope");
  await setBranchScope("bos/testfixture-recipe-box", { kind: "marketplace-item", itemId: "recipe-box", marketplaceId: "team-apps" });
  const ask = async (q: string) => (await (await GET(new Request(`http://bos.test/api/marketplace/writable?${q}`))).json()) as Record<string, unknown>;
  expect((await ask("item=notes")).home).toEqual({ id: "team-apps", label: "Team apps" });
  expect((await ask("item=recipe-box")).home).toBeNull();
  expect((await ask("branch=bos/testfixture-recipe-box")).branchMarketplace).toEqual({ id: "team-apps", label: "Team apps" });
  expect((await ask("branch=bos/unscoped")).branchMarketplace).toBeNull();
});
