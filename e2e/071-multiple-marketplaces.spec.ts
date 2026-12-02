import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { freshConversation } from "./_chat";
import { suiteDataDir } from "./rig/env.mjs";

// 071 T059 — the user's own marketplaces, end to end, through the UI:
//
//   1. add two marketplaces in Settings → Repositories ("Create new");
//   2. ask for a NEW app in chat: the branch card asks WHICH marketplace (the
//      picker), and the branch is tied to the one chosen;
//   3. move an app from one marketplace to the other with the Marketplace
//      app's "Move to…";
//   4. remove the marketplace the move emptied.
//
// The app to move is SEEDED into the first marketplace's live repository. An
// app created from chat lives on its feature branch until promoted, and a
// promote is a full build — that path has its own specs; this one is about
// the marketplaces.
//
// Desktop-global (playwright.config.ts): while it runs, the rig has more than
// one marketplace of the user's, so every "new app" flow in another spec would
// stop to ask which.
//
//   npm run e2e:rig run -- e2e/071-multiple-marketplaces.spec.ts

const FIRST = "e2e-071-first";
const SECOND = "e2e-071-second";
const ITEM = "e2e-071-notes";
const NEW_APP = "e2e-071-recipes";
const BRANCH = "testfixture-071-new-app";

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;
const dataDir = () => suiteDataDir(process.env);
const marketplaceRoot = (id: string) => join(dataDir(), "user-marketplaces", id);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@local", ...args], { cwd, encoding: "utf8" }).trim();

async function openRepositories(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Repositories", exact: true }).click();
  return win;
}

async function addMarketplace(page: Page, id: string) {
  const win = await openRepositories(page);
  await win.getByRole("button", { name: "Add repository" }).first().click();
  await page.getByRole("button", { name: /Create new/ }).click();
  await page.locator("select").filter({ has: page.locator('option[value="marketplace"]') }).selectOption("marketplace");
  await page.getByPlaceholder("my-apps").fill(id);
  await page.getByRole("button", { name: "Create and add" }).click();
  await expect(win.getByTestId(`repository-${id}`)).toBeVisible({ timeout: 30_000 });
  return win;
}

/** Commit an app into a marketplace's live repository, catalogued — as if it
 *  had been built and promoted there. */
function seedApp(id: string, itemId: string) {
  const root = marketplaceRoot(id);
  mkdirSync(join(root, "items", itemId, "app"), { recursive: true });
  writeFileSync(join(root, "items", itemId, "app", "index.html"), "<!doctype html><p>notes</p>");
  const manifestPath = join(root, "marketplace.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { items?: unknown[] };
  manifest.items = [
    ...(manifest.items ?? []),
    { id: itemId, name: "E2E 071 Notes", description: "seeded by 071-multiple-marketplaces", app: { entrypoint: `items/${itemId}/app`, runtime: "iframe", version: "1.0.0" } },
  ];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", `seed ${itemId}`);
}

test.describe.serial("071 — your own marketplaces", () => {
  test.afterAll(async ({ request }) => {
    // Whatever a failed run left behind: the rig's marketplace count is what
    // every later spec's "new app" depends on.
    for (const id of [FIRST, SECOND]) {
      if (!existsSync(marketplaceRoot(id))) continue;
      rmSync(join(dataDir(), "system", ITEM), { force: true });
      const res = await request.post("/api/repositories", { data: { op: "remove", id, mode: "delete" } });
      if (!res.ok()) console.warn(`[071] removing ${id}: HTTP ${res.status()} ${await res.text()}`);
    }
  });

  test("two marketplaces added in Settings → Repositories are both yours", async ({ page }) => {
    await addMarketplace(page, FIRST);
    await page.getByTestId("window-settings").getByLabel("Close").click();
    await addMarketplace(page, SECOND);
    for (const id of [FIRST, SECOND]) {
      expect(existsSync(join(marketplaceRoot(id), ".git")), `${id} is a git repository`).toBe(true);
      expect(JSON.parse(readFileSync(join(marketplaceRoot(id), "marketplace.json"), "utf8")).id).toBe(id);
    }
  });

  test("a new app's branch card asks which marketplace, and the branch is tied to the one chosen", async ({ page, request }) => {
    await page.getByTestId("dock-build-studio").click();
    const win = page.getByTestId("window-build-studio");
    await expect(win).toBeVisible();
    await freshConversation(page, win, "build-studio");
    await win.getByTestId("chat-textarea").fill(
      script([
        {
          text: "a branch for the new app",
          tools: [{ name: "dev_branch_request", args: { task: "a recipes app", scope: "marketplace-item", scopeId: NEW_APP, suggestedBranch: BRANCH } }],
        },
        { text: "done" },
      ]),
    );
    await win.getByTestId("chat-send-button").click();

    const card = win.getByTestId("branch-card");
    await expect(card).toBeVisible({ timeout: 30_000 });
    const picker = card.getByTestId("branch-card-marketplaces");
    await expect(picker.getByRole("radio", { name: new RegExp(FIRST) })).toBeVisible();
    await picker.getByRole("radio", { name: new RegExp(SECOND) }).check();
    await card.getByRole("textbox").fill(BRANCH);
    await card.getByRole("button", { name: "Create & continue" }).click();
    await expect(card).toHaveCount(0, { timeout: 30_000 });

    const res = await request.get(`/api/marketplace/writable?branch=${encodeURIComponent(`bos/${BRANCH}`)}`);
    expect(res.ok()).toBe(true);
    expect(((await res.json()) as { branchMarketplace?: { id: string } }).branchMarketplace?.id).toBe(SECOND);
  });

  test("Move to… carries an app to the other marketplace, and the emptied one can be removed", async ({ page }) => {
    seedApp(FIRST, ITEM);

    await page.getByTestId("dock-marketplace").click();
    const market = page.getByTestId("window-marketplace");
    await expect(market).toBeVisible();
    await market.getByTestId(`marketplace-move-${ITEM}`).click({ timeout: 30_000 });
    await page.getByRole("radio", { name: new RegExp(SECOND) }).check();
    // The dialog says, before the click, which branch of each repository the
    // move commits straight to.
    await expect(page.getByText(/commits directly to/)).toContainText("main");
    await page.getByRole("button", { name: "Move", exact: true }).click();
    // The move's own outcome, not the first file to appear: the copy lands in
    // the target before the source is removed and committed.
    await expect(market.getByText(/^Moved E2E 071 Notes to /)).toBeVisible({ timeout: 30_000 });
    expect(existsSync(join(marketplaceRoot(SECOND), "items", ITEM, "app", "index.html"))).toBe(true);
    expect(existsSync(join(marketplaceRoot(FIRST), "items", ITEM))).toBe(false);
    expect(git(marketplaceRoot(SECOND), "log", "-1", "--format=%s")).toContain(ITEM);

    const settings = await openRepositories(page);
    const row = settings.getByTestId(`repository-${FIRST}`);
    await row.getByTitle("More").click();
    await page.getByRole("button", { name: "Remove…" }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(row).toHaveCount(0, { timeout: 30_000 });
    expect(existsSync(marketplaceRoot(FIRST))).toBe(false);
  });
});
