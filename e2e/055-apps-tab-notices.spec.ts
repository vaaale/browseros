import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// 055 D-5 / FR-016: Settings → Apps shows what an uninstall reports. The tab
// used to ignore the DELETE response entirely — an uninstall that failed, or
// one whose service cascade failed, looked exactly like a clean one — and it
// read a failed capabilities fetch as "no capabilities" (`.catch(() => ({}))`).
// Since 057 every uninstall is confirmed in UninstallItemDialog and sent as
// the one `uninstall-item` op.
//
//   npm run test:e2e -- e2e/055-apps-tab-notices.spec.ts
//
// The app list and the uninstall responses are stubbed (page.route), so the
// failure is deterministic and no real item is touched.

const PROBE = { id: "probe-notice-app", name: "Probe Notice App", icon: "Box", createdAt: 1, dir: "/probe-notice-app/app", status: "installed" };

async function openAppsTab(page: Page) {
  await page.route("**/api/apps", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ contentType: "application/json", body: JSON.stringify({ apps: [PROBE] }) })
      : route.continue(),
  );
  await page.route(`**/api/apps/${PROBE.id}/capabilities`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: PROBE.id, capabilities: [], declared: [] }) }),
  );
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Apps", exact: true }).click();
  await expect(win.getByText(PROBE.name)).toBeVisible();
  return win;
}

/** The one uninstall op every Uninstall button sends through its dialog (057). */
async function stubUninstall(page: Page, answer: { status?: number; body: unknown }) {
  await page.route("**/api/marketplace", (route) => {
    const body = route.request().postDataJSON() as { op?: string } | null;
    if (body?.op !== "uninstall-item") return route.continue();
    return route.fulfill({ status: answer.status ?? 200, contentType: "application/json", body: JSON.stringify(answer.body) });
  });
}

async function confirmUninstall(page: Page, win: Awaited<ReturnType<typeof openAppsTab>>) {
  await win.getByRole("button", { name: "Uninstall" }).first().click();
  const dialog = page.getByRole("dialog", { name: `Uninstall ${PROBE.name}?` });
  await dialog.getByRole("button", { name: "Uninstall" }).click();
  return dialog;
}

test("an uninstall's warnings are shown", async ({ page }) => {
  await stubUninstall(page, { body: { ok: true, warnings: [`${PROBE.id}: stopping its service failed: worker gone`], keptAgents: [] } });
  const win = await openAppsTab(page);
  await confirmUninstall(page, win);
  await expect(win.getByTestId("apps-notice")).toContainText("stopping its service failed: worker gone");
});

test("an uninstall that fails says why", async ({ page }) => {
  await stubUninstall(page, { status: 400, body: { error: "boom: link is busy" } });
  const win = await openAppsTab(page);
  const dialog = await confirmUninstall(page, win);
  // The failure stays in the dialog, with its cause (057 design §3.11 screen 6).
  await expect(dialog.getByRole("alert")).toContainText("boom: link is busy");
});
