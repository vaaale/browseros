import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// What the user is shown of an item that uses embeddings (spec 065 C-2,
// FR-009; design §5.3; mockup screens 1 and 2). A declaration the user is
// SHOWN — with the install consent, with a sync that adds it, and in
// Settings → Apps — never a toggle.
//
// The server side (the one manifest reader, the 409's `uses`, the sync's
// `addsUses`) is pinned by tests/apps/plugin-uses.test.ts, plugin-consent.test.ts
// and sync-consent.test.ts. Here the answers are stubbed (page.route), as in
// e2e/057-marketplace-consent.spec.ts and e2e/055-apps-tab-notices.spec.ts, so
// this pins what the screens draw from them.
//
//   npm run e2e:rig run -- e2e/065-item-embeddings.spec.ts

const SENTENCE = "sends text to your embeddings model (Settings → AI Provider) — on a paid provider, that is billed to you.";

const RECALL = { id: "e2e-recall", name: "E2E Recall", description: "recalls by similarity", serverPlugin: { version: "0.1.0" } };
const QUIET = { id: "e2e-quiet", name: "E2E Quiet", description: "embeds nothing", serverPlugin: { version: "0.1.0" } };
const CATALOG = {
  marketplaces: [{ id: "e2e-065-market", url: "https://example.test/e2e-065.git", name: "E2E 065 Market", lastSynced: null, items: [RECALL, QUIET] }],
  installedItemIds: [] as string[],
};

const refusal = (item: { id: string; name: string }, uses?: string[]) => ({
  error: `"${item.name}" comes from the marketplace "e2e-065-market" and ships a plugin — server code that runs inside BOS.`,
  code: "plugin-consent-required",
  commit: "a".repeat(40),
  itemId: item.id,
  itemName: item.name,
  marketplaceId: "e2e-065-market",
  ships: ["plugin"],
  ...(uses ? { uses } : {}),
});

async function openMarketplace(page: Page, onOp: (body: { op?: string; itemId?: string; trust?: boolean }) => { status: number; body: unknown } | undefined) {
  await page.route("/api/marketplace", async (route) => {
    const req = route.request();
    if (req.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CATALOG) });
    const answer = onOp(req.postDataJSON() as { op?: string });
    if (!answer) return route.continue();
    return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
  });
  await page.getByText("Marketplace", { exact: true }).first().dblclick();
}

test("the install consent adds the embeddings sentence for an item that declares it, and not for one that does not", async ({ page }) => {
  await openMarketplace(page, (body) => {
    if (body.op !== "install-item") return undefined;
    return body.itemId === RECALL.id ? { status: 409, body: refusal(RECALL, ["embeddings"]) } : { status: 409, body: refusal(QUIET, []) };
  });

  await page.getByTestId(`marketplace-item-${RECALL.id}`).getByRole("button", { name: "Install" }).click();
  const recall = page.getByRole("dialog", { name: "E2E Recall runs code inside BOS" });
  await expect(recall).toBeVisible();
  await expect(recall).toContainText(`It also ${SENTENCE}`);
  await expect(recall.locator("b", { hasText: "embeddings model" })).toBeVisible();
  await recall.getByRole("button", { name: "Cancel" }).click();
  await expect(recall).toHaveCount(0);

  await page.getByTestId(`marketplace-item-${QUIET.id}`).getByRole("button", { name: "Install" }).click();
  const quiet = page.getByRole("dialog", { name: "E2E Quiet runs code inside BOS" });
  await expect(quiet).toBeVisible();
  await expect(quiet).toContainText("server-side code that runs inside your BOS process");
  await expect(quiet).not.toContainText("embeddings model");
});

test("the sync consent names the item whose update adds the declaration", async ({ page }) => {
  await openMarketplace(page, (body) => {
    if (body.op !== "sync") return undefined;
    return {
      status: 409,
      body: {
        error: "would change code",
        code: "plugin-consent-required",
        commit: "b".repeat(40),
        marketplaceId: "e2e-065-market",
        items: [
          { itemId: RECALL.id, itemName: RECALL.name, addsUses: ["embeddings"] },
          { itemId: QUIET.id, itemName: QUIET.name, addsUses: [] },
        ],
      },
    };
  });

  await page.getByRole("button", { name: "Sync" }).first().click();
  const dialog = page.getByRole("dialog", { name: "E2E 065 Market updates code that runs inside BOS" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`E2E Recall now also ${SENTENCE}`);
  await expect(dialog).not.toContainText("E2E Quiet now also");
});

const APP = { id: "e2e-recall-app", name: "E2E Recall App", icon: "Box", createdAt: 1, dir: "/e2e-recall-app/app", status: "installed" };
const view = (v: { id: string; name: string; facets: string[]; uses: string[]; version?: string }) => ({
  description: "",
  origin: "marketplace",
  marketplaceId: "e2e-065-market",
  broken: false,
  hasData: false,
  agents: 0,
  ...v,
});

test("Settings → Apps: an app's panel lists what its plugin uses; a plugin-only row carries the chip, with the sentence as its title", async ({ page }) => {
  await page.route("**/api/apps", (route) =>
    route.request().method() === "GET" ? route.fulfill({ contentType: "application/json", body: JSON.stringify({ apps: [APP] }) }) : route.continue(),
  );
  await page.route(`**/api/apps/${APP.id}/capabilities`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: APP.id, capabilities: [], declared: [] }) }),
  );
  await page.route("**/api/items", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          view({ id: APP.id, name: APP.name, facets: ["app", "plugin"], uses: ["embeddings"] }),
          view({ id: "e2e-knowledge", name: "E2E Knowledge Index", version: "0.2.0", facets: ["plugin"], uses: ["embeddings"] }),
          view({ id: "e2e-voice", name: "E2E Voice", facets: ["plugin"], uses: [] }),
        ],
      }),
    }),
  );
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Apps", exact: true }).click();
  await expect(win.getByText(APP.name)).toBeVisible();

  await win.getByTitle("Manage capabilities").first().click();
  await expect(win.getByText("Its plugin also uses")).toBeVisible();
  await expect(win.getByText("— sends text to your embeddings model (Settings → AI Provider) to find related passages. Declared by the item; uninstall it to stop.")).toBeVisible();

  const knowledge = win.locator("div", { hasText: /^E2E Knowledge Index/ }).filter({ has: page.getByText("plugin", { exact: true }) }).last();
  const chip = knowledge.getByText("embeddings", { exact: true });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute("title", "Sends text to your embeddings model (Settings → AI Provider) to find related passages. Declared by the item; uninstall it to stop.");
  const voice = win.locator("div", { hasText: /^E2E Voice/ }).filter({ has: page.getByText("plugin", { exact: true }) }).last();
  await expect(voice.getByText("embeddings", { exact: true })).toHaveCount(0);
});
