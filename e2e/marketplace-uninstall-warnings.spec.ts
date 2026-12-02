import { test, expect } from "./fixtures";

// Uninstalling an item whose plugin's deactivate() throws still uninstalls it —
// BOS releases everything the plugin registered — but the server returns the
// failure as a warning (`{ ok: true, warnings: [...] }`), and the user must see
// it: the plugin did not shut down cleanly. Before, the failure was only
// logged, and the app said "Uninstalled".
//
// The catalog and the uninstall op are stubbed (the server side is covered by
// tests/apps/plugin-item-lifecycle.test.ts); this pins the render path.
//
//   npx playwright test e2e/marketplace-uninstall-warnings.spec.ts

const CATALOG = {
  marketplaces: [
    {
      id: "e2e-market",
      url: "https://example.test/e2e-market.git",
      name: "E2E Market",
      lastSynced: null,
      items: [{ id: "probe-voice", name: "Probe Voice", description: "a plugin-only item", voiceEngine: { version: "0.1.0" } }],
    },
  ],
  installedItemIds: ["probe-voice"],
};

test("an uninstall whose plugin failed to shut down cleanly says so", async ({ page }) => {
  let uninstalled = false;
  await page.route("/api/marketplace", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      const body = uninstalled ? { ...CATALOG, installedItemIds: [] } : CATALOG;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    const op = (req.postDataJSON() as { op?: string }).op;
    if (op !== "uninstall-item") return route.continue();
    uninstalled = true;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, warnings: ["plugin probe-voice: deactivate() failed: boom: socket would not close"] }),
    });
  });

  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible().catch(() => false)) await skip.click().catch(() => {});
  await page.getByText("Marketplace", { exact: true }).first().dblclick();

  const item = page.getByTestId("marketplace-item-probe-voice");
  await item.getByRole("button", { name: "Uninstall" }).click();
  // Confirmed in the one uninstall dialog (057).
  await page.getByRole("dialog", { name: "Uninstall Probe Voice?" }).getByRole("button", { name: "Uninstall" }).click();

  await expect(page.getByText(/Uninstalled "Probe Voice", but: .*deactivate\(\) failed: boom: socket would not close/)).toBeVisible();
  // The uninstall itself happened: the item no longer shows as installed.
  await expect(item.getByRole("button", { name: "Uninstall" })).toHaveCount(0);
});
