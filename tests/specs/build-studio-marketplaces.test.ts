// Build Studio shows each of the user's marketplaces under its own heading,
// and "New app in <m>" creates the app in m — or refuses, never writing it
// somewhere else (071, US2 scenario 5, FR-032).
//
//   npm run test:unit -- tests/specs/build-studio-marketplaces.test.ts
//
// The tree flattened every item under ONE synthetic "User Apps" heading, and
// `lifecycle.ts` synthesised ONE store for it:
//
//     const LOCAL_MARKETPLACE = "user-apps";
//     if (storeId === LOCAL_MARKETPLACE) return localMarketplaceStore();
//
// Now each marketplace is a store an op can address by its id; the item
// groups carry the marketplace they live in, which is what the sidebar groups
// them by. Driven through POST /api/specs and the tree the sidebar renders.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { POST } from "../../src/app/api/specs/route";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { specTree } from "../../src/lib/specs/pipeline";
import { stubConversationBranch } from "./_conversation-branch";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("build-studio-marketplaces");
});
test.afterEach(() => env.cleanup());

/** `branch` is the CONVERSATION's branch: the route resolves it from the
 *  conversation id (005 FR-012) and takes none from the request. */
async function post({ branch, ...body }: Record<string, unknown>) {
  const conv = stubConversationBranch();
  try {
    conv.set(typeof branch === "string" ? branch : undefined);
    const res = await POST(new NextRequest("http://bos.test/api/specs", { method: "POST", body: JSON.stringify({ ...body, conversationId: conv.id }) }));
    return { status: res.status, body: (await res.json()) as { error?: string } };
  } finally {
    conv.restore();
  }
}

test("every item group says which marketplace it lives in", async () => {
  buildUserMarketplaces(env.dir);
  const groups = (await specTree()).filter((g) => g.owner === "item");
  const where = Object.fromEntries(groups.map((g) => [g.name, g.marketplaceId]));
  expect(where).toMatchObject({ "item-pomodoro": "alex-apps", "item-unit-converter": "alex-apps", "item-notes": "team-apps" });
});

test("New app on a marketplace's heading creates the app there", async () => {
  const { team, alex } = buildUserMarketplaces(env.dir);
  await setBranchScope("bos/testfixture-recipe-box", { kind: "marketplace-item", itemId: "recipe-box", marketplaceId: "team-apps" });
  const r = await post({ op: "create-project", store: "team-apps", name: "Recipe Box", branch: "bos/testfixture-recipe-box" });
  expect(r.body.error).toBeUndefined();
  expect(existsSync(join(team, "items", "recipe-box", "specs", "001-recipe-box", "spec.md"))).toBe(true);
  expect(existsSync(join(alex, "items", "recipe-box"))).toBe(false);
});

test("New app on a heading the active branch is NOT tied to is refused — never written into the branch's marketplace instead", async () => {
  const { team, alex } = buildUserMarketplaces(env.dir);
  await setBranchScope("bos/testfixture-recipe-box", { kind: "marketplace-item", marketplaceId: "alex-apps" });
  const r = await post({ op: "create-project", store: "team-apps", name: "Recipe Box", branch: "bos/testfixture-recipe-box" });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/alex-apps/);
  expect(r.body.error).toMatch(/team-apps/);
  expect(existsSync(join(alex, "items", "recipe-box"))).toBe(false);
  expect(existsSync(join(team, "items", "recipe-box"))).toBe(false);
});

test("the old synthetic `user-apps` store is gone: an id that is no marketplace of the user's is an unknown store", async () => {
  buildUserMarketplaces(env.dir);
  const r = await post({ op: "create-project", store: "user-apps", name: "X", branch: "bos/testfixture-x" });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/Unknown spec store "user-apps"/);
});
