import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "./fixtures";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";
import { e2eMarketplace } from "./_fixtures/marketplace";

// A fresh user, local-only repositories, adopting a spec from a marketplace.
//
// REPRODUCTION (2026-10-15, production, user "swon" — user-specs and the
// user's marketplace both initialised empty, no remote):
//
//   1. Marketplace → "Adopt spec" on Falling Blocks wrote
//      user-specs/falling-blocks/ — at the store ROOT, with no project.json —
//      and committed it onto user-specs' master. Build Studio lists only
//      Projects at a store's top level, so the spec never appeared. Adopting
//      again produced an equally invisible falling-blocks-2.
//   2. Build Studio showed no USER APPS heading at all: it was built from the
//      user's items, and there were none — and that heading is the only place
//      "New app" lives, so a new user could not create a first app there.
//   3. With no feature branch selected, the user-specs badge read "not on this
//      branch".
//
// Adopting now forks the spec into a new item of the user's own marketplace,
// on a feature branch, and hands off to Build Studio to ask for that branch.
// (071: one heading per marketplace of the user's, so "USER APPS" is now the
// heading of the rig's marketplace.)
//
//   npm run e2e:rig run -- e2e/adopt-spec.spec.ts

const ITEM_ID = "e2e-adopt-blocks";
const ITEM_NAME = "E2E Adopt Blocks";
// The branch the adopt flow is given: bos/testfixture-adopt (prefix supplied by the dialog).
const BRANCH_NAME = "testfixture-adopt";
const MARKET_REPO = path.join(rigRoot(process.env), "fixtures", "e2e-adopt-market");

/** A marketplace as a real git repo, registered through the product's own
 *  "add" op — the fixture is bundled, nothing is assumed to be installed. */
function writeMarketRepo(): void {
  rmSync(MARKET_REPO, { recursive: true, force: true });
  const spec = path.join(MARKET_REPO, "items", ITEM_ID, "spec");
  mkdirSync(spec, { recursive: true });
  writeFileSync(path.join(spec, "spec.md"), `# ${ITEM_NAME}\n\nAdopted in an e2e run.\n`);
  writeFileSync(path.join(spec, "plan.md"), "# Plan\n");
  writeFileSync(
    path.join(MARKET_REPO, "marketplace.json"),
    JSON.stringify({
      id: "e2e-adopt-market",
      name: "E2E Adopt Market",
      version: "0.1.0",
      items: [{ id: ITEM_ID, name: ITEM_NAME, description: "fixture", spec: { path: `items/${ITEM_ID}/spec`, version: "0.0.0" } }],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: MARKET_REPO });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-q", "-m", "fixture market");
}

async function openBuildStudio(page: import("@playwright/test").Page) {
  await page.getByTestId("dock-build-studio").click();
  const win = page.getByTestId("window-build-studio");
  await expect(win).toBeVisible({ timeout: 20_000 });
  return win;
}

test.describe.configure({ mode: "serial" });

test.describe("Adopting a marketplace spec, as a fresh user", () => {
  let marketId = "";

  test.beforeAll(async ({ request }) => {
    writeMarketRepo();
    const res = await request.post("/api/marketplace", { data: { op: "add", url: MARKET_REPO } });
    expect(res.ok(), await res.text()).toBe(true);
    marketId = ((await res.json()) as { marketplace: { id: string } }).marketplace.id;
  });

  test.afterAll(async ({ request }) => {
    const res = await request.post("/api/marketplace", { data: { op: "remove", id: marketId } });
    if (!res.ok()) console.warn(`[adopt-spec] removing marketplace ${marketId}: HTTP ${res.status()} ${await res.text()}`);
    rmSync(MARKET_REPO, { recursive: true, force: true });
  });

  test("a marketplace's heading is shown — with New app — before the user has any apps in it", async ({ page }) => {
    // Red only when the marketplace has no items, which is how a fresh rig's
    // starts; a parallel spec that installs one makes this pass vacuously,
    // never fail.
    const marketplace = e2eMarketplace(suiteDataDir(process.env));
    const win = await openBuildStudio(page);
    // The heading row (it carries the context menu), whatever the label says.
    const heading = win.getByTestId(`marketplace-heading-${marketplace.id}`).locator(":scope > div").first();
    await expect(heading).toBeVisible({ timeout: 20_000 });
    await heading.click({ button: "right" });
    // 071: the item names its marketplace — "New app in <label>…".
    await expect(page.getByText(/^New app in .+…$/)).toBeVisible();
  });

  test("with no feature branch selected, the user-specs badge says so", async ({ page }) => {
    const win = await openBuildStudio(page);
    await expect(win.getByTestId("user-specs-branch-badge").first()).toHaveText("no branch selected", { timeout: 20_000 });
  });

  test("Adopt asks for a branch, then the spec opens as a new item under USER APPS", async ({ page }) => {
    test.setTimeout(120_000);
    await page.getByTestId("dock-marketplace").click();
    const card = page.getByTestId(`marketplace-item-${ITEM_ID}`);
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByRole("button", { name: "Adopt spec" }).click();

    // Build Studio takes over and asks for the branch the fork will ride.
    const win = page.getByTestId("window-build-studio");
    await expect(win).toBeVisible({ timeout: 20_000 });
    const input = page.getByTestId("prompt-dialog-input");
    await expect(input).toBeVisible({ timeout: 20_000 });
    await input.fill(BRANCH_NAME);
    await page.getByRole("button", { name: "Start", exact: true }).click();

    // The adopted spec opens, and its item is in the tree under USER APPS.
    await expect(win.getByText("Adopted in an e2e run.")).toBeVisible({ timeout: 60_000 });
    // The tree labels an item by its humanised id, with the branch it rides.
    await expect(
      win.getByTestId("build-studio-tree").getByRole("button", { name: /Adopt Blocks.*bos\/testfixture-adopt/i }),
    ).toBeVisible();
    await expect(win.getByText(/Could not adopt/)).toHaveCount(0);
  });
});
