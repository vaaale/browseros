// Which marketplace a new piece of work goes to is decided ONCE — when its
// branch is created — and recorded on the branch scope (071, FR-020–022).
//
//   npm run test:unit -- tests/specs/branch-scope-resolution.test.ts
//
// With one `data/user-apps` there was nothing to decide: a marketplace-item
// scope was `{ kind: "marketplace-item", itemId? }` and every such branch
// coupled the same repository. With several, the scope must say which, and:
//   - an EXISTING item's marketplace is wherever it lives — a contradicting
//     choice is refused, not obeyed;
//   - a NEW item with exactly one marketplace takes it, without a question;
//   - a NEW item with several and none named is AMBIGUOUS — the route answers
//     409 with the choices, which is what the chat card shows as its picker;
//   - no marketplace at all is refused, naming where to add one.
// Driven through the route both the chat card and Build Studio's dialog call.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces, EXPECTED } from "../fixtures/user-marketplaces.mjs";
import { POST } from "../../src/app/api/assistant/feature-branches/route";
import { getBranchScope } from "../../src/lib/specs/branch-scope";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("branch-scope-resolution");
});
test.afterEach(() => env.cleanup());

/** As the chat card posts it. The Supervisor guard makes createFeatureBranch
 *  throw (treated as success by design), so no branch is cut in the checkout. */
async function create(body: Record<string, unknown>) {
  const prev = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";
  try {
    const res = await POST(new NextRequest("http://localhost/api/assistant/feature-branches", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
  }
}

function oneMarketplace(dataDir: string, id: string) {
  const root = join(dataDir, "user-marketplaces", id);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
}

test("a new app with several marketplaces and none named is ambiguous — 409 with the choices, nothing recorded", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-recipe-box", scope: "marketplace-item", scopeId: "recipe-box" });
  expect(r.status).toBe(409);
  const choices = (r.json.ambiguous as { marketplaces: Array<{ id: string }> }).marketplaces.map((m) => m.id);
  expect(choices).toEqual(EXPECTED.usable);
  expect(await getBranchScope("bos/testfixture-recipe-box")).toBeUndefined();
});

test("a new app in the marketplace the user named is recorded with it", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-recipe-box", scope: "marketplace-item", scopeId: "recipe-box", marketplaceId: "team-apps" });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(await getBranchScope("bos/testfixture-recipe-box")).toEqual({ kind: "marketplace-item", itemId: "recipe-box", marketplaceId: "team-apps" });
});

test("an existing app goes where it lives, without being asked", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-pomodoro-fix", scope: "marketplace-item", scopeId: "pomodoro" });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(await getBranchScope("bos/testfixture-pomodoro-fix")).toEqual({ kind: "marketplace-item", itemId: "pomodoro", marketplaceId: "alex-apps" });
});

test("an existing app named into ANOTHER marketplace is refused, naming where it lives", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-pomodoro-fix", scope: "marketplace-item", scopeId: "pomodoro", marketplaceId: "team-apps" });
  expect(r.status).toBe(400);
  expect(String(r.json.error)).toMatch(/pomodoro.*alex-apps/);
  expect(await getBranchScope("bos/testfixture-pomodoro-fix")).toBeUndefined();
});

test("a marketplace that does not exist is refused, naming the ones that do", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-recipe-box", scope: "marketplace-item", scopeId: "recipe-box", marketplaceId: "ghost" });
  expect(r.status).toBe(400);
  expect(String(r.json.error)).toMatch(/ghost.*alex-apps/);
});

test("with exactly one marketplace a new app takes it — there is nothing to ask", async () => {
  oneMarketplace(env.dir, "solo");
  const r = await create({ name: "testfixture-recipe-box", scope: "marketplace-item", scopeId: "recipe-box" });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(await getBranchScope("bos/testfixture-recipe-box")).toEqual({ kind: "marketplace-item", itemId: "recipe-box", marketplaceId: "solo" });
});

test("with no marketplace at all a new app is refused, saying where to add one", async () => {
  const r = await create({ name: "testfixture-recipe-box", scope: "marketplace-item", scopeId: "recipe-box" });
  expect(r.status).toBe(400);
  expect(String(r.json.error)).toMatch(/Settings → Repositories/);
});

test("a BOS-core branch is unchanged", async () => {
  buildUserMarketplaces(env.dir);
  const r = await create({ name: "testfixture-core-change", scope: "bos-core" });
  expect(r.status).toBe(200);
  expect(await getBranchScope("bos/testfixture-core-change")).toEqual({ kind: "bos-core" });
});
