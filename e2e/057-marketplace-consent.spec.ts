import { test, expect } from "./fixtures";

// The Marketplace asks for consent before a marketplace item's server code runs
// in BOS — and records the answer by repeating the request with `trust: true`
// (spec 057 FR-005a, Q-10; design §3.11 screen 7, §8 row 39).
//
// The server decides (tests/apps/plugin-consent.test.ts, sync-consent.test.ts):
// an install or a sync that needs consent answers 409 `plugin-consent-required`.
// Before 057 the app had only a `window.confirm`, for method packs alone, and
// nothing ever recorded the answer. Here the install and sync ops are stubbed,
// so this pins the dialog and the repeated request.
//
//   npm run test:e2e -- e2e/057-marketplace-consent.spec.ts

const ITEM = { id: "probe-engine", name: "Probe Engine", description: "a voice engine", voiceEngine: { version: "0.1.0" } };
const CATALOG = {
  marketplaces: [{ id: "e2e-market", url: "https://example.test/e2e-market.git", name: "E2E Market", lastSynced: null, items: [ITEM] }],
  installedItemIds: [] as string[],
};
const COMMIT = "a".repeat(40);

const CONSENT = {
  error: '"Probe Engine" comes from the marketplace "e2e-market" and ships a plugin — server code that runs inside BOS.',
  code: "plugin-consent-required",
  itemId: "probe-engine",
  itemName: "Probe Engine",
  marketplaceId: "e2e-market",
  commit: COMMIT,
};

type Op = { op?: string; trust?: boolean };

test("installing an item that runs code asks first; Cancel installs nothing; Trust repeats it with consent", async ({ page }) => {
  const ops: Op[] = [];
  let installed = false;
  await page.route("/api/marketplace", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      const body = { ...CATALOG, installedItemIds: installed ? ["probe-engine"] : [] };
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    const body = req.postDataJSON() as Op;
    ops.push(body);
    if (body.op !== "install-item") return route.continue();
    if (body.trust !== true) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(CONSENT) });
    installed = true;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ installed: { pluginId: "probe-engine" } }) });
  });
  await page.getByText("Marketplace", { exact: true }).first().dblclick();
  const item = page.getByTestId("marketplace-item-probe-engine");

  await item.getByRole("button", { name: "Install" }).click();
  const dialog = page.getByRole("dialog", { name: "Probe Engine runs code inside BOS" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("E2E Market");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(ops.filter((o) => o.op === "install-item")).toEqual([{ op: "install-item", id: "e2e-market", itemId: "probe-engine" }]);

  await item.getByRole("button", { name: "Install" }).click();
  await page.getByRole("dialog", { name: "Probe Engine runs code inside BOS" }).getByRole("button", { name: "Trust and install" }).click();
  await expect(page.getByText(/Installed "Probe Engine"/)).toBeVisible();
  expect(ops.filter((o) => o.op === "install-item").at(-1)).toMatchObject({ itemId: "probe-engine", trust: true, commit: COMMIT });
});

test("a sync that would change code you consented to asks first, listing the items", async ({ page }) => {
  const ops: Op[] = [];
  await page.route("/api/marketplace", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...CATALOG, installedItemIds: ["probe-engine"] }) });
    }
    const body = req.postDataJSON() as Op;
    ops.push(body);
    if (body.op !== "sync") return route.continue();
    if (body.trust !== true) {
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "would change code", code: "plugin-consent-required", marketplaceId: "e2e-market", commit: COMMIT, items: [{ itemId: "probe-engine", itemName: "Probe Engine" }] }),
      });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, reloaded: ["probe-engine"], reloadFailures: [] }) });
  });
  await page.getByText("Marketplace", { exact: true }).first().dblclick();

  await page.getByRole("button", { name: "Sync" }).first().click();
  const dialog = page.getByRole("dialog", { name: "E2E Market updates code that runs inside BOS" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Probe Engine");
  await dialog.getByRole("button", { name: "Trust and update" }).click();
  await expect(page.getByText(/Synced E2E Market/)).toBeVisible();
  expect(ops.filter((o) => o.op === "sync").at(-1)).toMatchObject({ id: "e2e-market", trust: true, commit: COMMIT });
});

// An app from a third-party marketplace is granted the capabilities its own
// app.json asks for only by the user's answer (035; tests/apps/install-grants
// .test.ts) — asked by the same dialog, even when the item ships no server code.
// Before, the install granted them on the first read, with no question at all.
test("installing a third-party app that asks for capabilities lists them, and Trust and install grants them", async ({ page }) => {
  const VIEWER = { id: "probe-viewer", name: "Probe Viewer", description: "an app", app: { entrypoint: "items/probe-viewer/app", runtime: "iframe" } };
  const ops: Op[] = [];
  await page.route("/api/marketplace", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      const body = { marketplaces: [{ ...CATALOG.marketplaces[0], items: [VIEWER] }], installedItemIds: [] };
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    const body = req.postDataJSON() as Op;
    ops.push(body);
    if (body.op !== "install-item") return route.continue();
    if (body.trust !== true) {
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "asks for capabilities", code: "plugin-consent-required", itemId: VIEWER.id, itemName: VIEWER.name, marketplaceId: "e2e-market", commit: COMMIT, ships: [], uses: [], capabilities: ["fs:read", "assistant"] }),
      });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ installed: {} }) });
  });
  await page.getByText("Marketplace", { exact: true }).first().dblclick();

  await page.getByTestId("marketplace-item-probe-viewer").getByRole("button", { name: "Install" }).click();
  const dialog = page.getByRole("dialog", { name: "Probe Viewer asks for access to BOS" });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText("server-side code");
  await expect(dialog.getByTestId("consent-capabilities")).toContainText("Read files");
  await expect(dialog.getByTestId("consent-capabilities")).toContainText("Assistant");
  await dialog.getByRole("button", { name: "Trust and install" }).click();
  await expect(page.getByText(/Installed "Probe Viewer"/)).toBeVisible();
  expect(ops.filter((o) => o.op === "install-item").at(-1)).toMatchObject({ trust: true, commit: COMMIT });
});
