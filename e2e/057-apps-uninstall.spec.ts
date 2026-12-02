import { test, expect } from "./fixtures";
import type { Locator, Page, Route } from "@playwright/test";

// Settings → Apps: the plugin capability where an app declares it, and one
// uninstall dialog that says what goes and asks about the data (spec 057
// FR-013, FR-018, FR-019; design §3.11 screens 5–6, §8 row 38).
//
//   npm run test:e2e -- e2e/057-apps-uninstall.spec.ts
//
// Uninstall happened on a click, with no word about the plugin and hook sets,
// the agents the item brought, or its data; there was no way to delete the
// data, and nothing said which edited agents were kept. The app list, the item
// view and the uninstall op are stubbed (the server side is
// tests/apps/uninstall-item.test.ts and tests/agent/item-agents.test.ts).

const APP = { id: "role-play", name: "Role Play", icon: "Drama", status: "installed", origin: "marketplace", marketplaceId: "bos-marketplace" };
const ITEM = { id: "role-play", name: "Role Play", description: "", facets: ["app", "plugin"], origin: "marketplace", broken: false, hasData: true, agents: 2 };

async function stub(page: Page, uninstall: (route: Route, body: { deleteData?: boolean }) => Promise<void>) {
  await page.route("**/api/apps", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ apps: [APP] }) }) : route.continue(),
  );
  await page.route("**/api/apps/role-play/capabilities", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ capabilities: ["plugin"], declared: ["plugin", "storage"] }) }),
  );
  await page.route("**/api/items", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [ITEM] }) }));
  await page.route("**/api/marketplace", async (route) => {
    const body = route.request().postDataJSON() as { op?: string; deleteData?: boolean };
    if (body?.op !== "uninstall-item") return route.continue();
    await uninstall(route, body);
  });
}

async function openApps(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Apps", exact: true }).click();
  return win;
}

test("the plugin capability is offered to an app that declares it", async ({ page }) => {
  await stub(page, async (route) => route.abort());
  const win = await openApps(page);
  await win.getByTitle("Manage capabilities").click();
  await expect(win.getByText("Talk to its own plugin", { exact: true })).toBeVisible();
  await expect(win.getByText(/Talk to its own plugin.* offered only to an app that declares/)).toBeVisible();
});

test("uninstall asks first, says what goes, and leaves the data unless asked", async ({ page }) => {
  const sent: Array<{ deleteData?: boolean }> = [];
  await stub(page, async (route, body) => {
    sent.push(body);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, warnings: [], keptAgents: [{ id: "narrator", name: "Story Narrator" }] }) });
  });
  const win = await openApps(page);
  await win.getByRole("button", { name: "Uninstall" }).click();

  const dialog = page.getByRole("dialog", { name: "Uninstall Role Play?" });
  await expect(dialog).toContainText("Removes its app, its plugin and its hook sets, and the agents it brought — except agents you edited, which are kept.");
  const data = dialog.getByRole("checkbox", { name: /Also delete Role Play's data/ });
  await expect(data).not.toBeChecked();
  await dialog.getByRole("button", { name: "Uninstall" }).click();

  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([{ op: "uninstall-item", itemId: "role-play", deleteData: false }]);
  await expect(win.getByTestId("apps-notice")).toContainText("Kept the agents you edited: Story Narrator");
});

// Escape closes a dialog (WAI-ARIA's dialog pattern). The shared Overlay drew
// role="dialog" aria-modal="true" and ignored the key: a dialog closed from
// the keyboard only if an input inside it happened to have focus.
test("Escape closes the uninstall dialog and uninstalls nothing", async ({ page }) => {
  const sent: unknown[] = [];
  await stub(page, async (route, body) => {
    sent.push(body);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, warnings: [], keptAgents: [] }) });
  });
  const win = await openApps(page);
  await win.getByRole("button", { name: "Uninstall" }).click();
  const dialog = page.getByRole("dialog", { name: "Uninstall Role Play?" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([]);
});

test("ticked, the data goes too; a failure stays in the dialog with its cause", async ({ page }) => {
  const sent: Array<{ deleteData?: boolean }> = [];
  await stub(page, async (route, body) => {
    sent.push(body);
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "stopping its service failed: EBUSY" }) });
  });
  const win = await openApps(page);
  await win.getByRole("button", { name: "Uninstall" }).click();
  const dialog = page.getByRole("dialog", { name: "Uninstall Role Play?" });
  await dialog.getByRole("checkbox", { name: /Also delete Role Play's data/ }).check();
  await dialog.getByRole("button", { name: "Uninstall" }).click();

  await expect(dialog.getByRole("alert")).toContainText("stopping its service failed: EBUSY");
  expect(sent).toEqual([{ op: "uninstall-item", itemId: "role-play", deleteData: true }]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});
