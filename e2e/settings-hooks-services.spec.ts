import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// Settings → Plugins held two unrelated things — the assistant's hook pipeline
// and service daemons — and showed none of the failures behind them:
//
//  - a hook that failed to switch on/off: PluginsTab ignored the PATCH status
//    (`await fetch(... PATCH ...); await loadPlugins();`), so the badge just
//    flipped back with no reason given;
//  - a failed load: `catch { setPlugins([]); }` turned it into "No plugins
//    installed";
//  - a damaged settings namespace (/api/config now carries `loadError`) and a
//    damaged voice-config.json (/api/voice now answers 500 with the cause) had
//    nowhere to be shown.
//
// The responses are stubbed: a plugin that really fails to start, or a really
// damaged settings file, would have to be planted in the rig's data — the
// server side of each is covered by the unit suite. These pin the RENDER path.
//
//   npx playwright test e2e/settings-hooks-services.spec.ts

async function openSettings(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  return win;
}

test.describe("Settings — Hooks and Services", () => {
  test("Hooks and Services are separate pages, and there is no Plugins page", async ({ page }) => {
    const win = await openSettings(page);
    await expect(win.getByRole("button", { name: "Hooks", exact: true })).toBeVisible();
    await expect(win.getByRole("button", { name: "Services", exact: true })).toBeVisible();
    await expect(win.getByRole("button", { name: "Plugins", exact: true })).toHaveCount(0);

    await win.getByRole("button", { name: "Hooks", exact: true }).click();
    await expect(win.getByTestId("hook-bos-memory")).toBeVisible();
    await expect(win.getByTestId("hook-bos-compaction")).toBeVisible();
    await expect(win.getByTestId("services-page")).toHaveCount(0);

    await win.getByRole("button", { name: "Services", exact: true }).click();
    await expect(win.getByTestId("services-page")).toBeVisible();
    await expect(win.getByTestId("hook-bos-memory")).toHaveCount(0);
  });

  test("a hook that fails to switch on says why", async ({ page }) => {
    await page.route("**/api/plugins", (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "plugin bos-memory: initialize() failed: boom: scheduler unavailable" }),
      });
    });
    const win = await openSettings(page);
    await win.getByRole("button", { name: "Hooks", exact: true }).click();

    await win.getByTestId("hook-toggle-bos-memory").click();

    await expect(win.getByTestId("hooks-error")).toContainText("initialize() failed: boom: scheduler unavailable");
  });

  test("a failed load is shown as an error, not as an empty pipeline", async ({ page }) => {
    await page.route("**/api/plugins", (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ plugins: [], error: "settings file plugins.json is damaged (not valid JSON)" }),
      });
    });
    const win = await openSettings(page);
    await win.getByRole("button", { name: "Hooks", exact: true }).click();

    await expect(win.getByTestId("hooks-error")).toContainText("plugins.json is damaged");
    await expect(win.getByText("No hooks installed.")).toHaveCount(0);
  });

  test("a settings page whose stored settings cannot be read shows the error on that page", async ({ page }) => {
    type Schema = { namespace: string; title: string; customComponent?: string; loadError?: string };
    // Pick the namespace up front, from the real list — a plain form page.
    const real = (await (await page.request.get("/api/config")).json()) as { schemas: Schema[] };
    const target = real.schemas.find((s) => !s.customComponent) ?? real.schemas[0];

    // Every read of the list — the window's, and the re-read a page does when
    // it is opened — answers with the real list, one page marked damaged. (A
    // route that fetched the real list per request lost the second response
    // to "Response has been disposed".)
    const damagedList = {
      schemas: real.schemas.map((s) =>
        s.namespace === target.namespace ? { ...s, loadError: `settings file ${target.namespace}.json is damaged (not valid JSON)` } : s,
      ),
    };
    await page.route("**/api/config", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: damagedList });
    });
    const win = await openSettings(page);

    // Opening a page re-reads Settings (so it never shows stale values): wait
    // for that read, so the route above is not still handling it when the test
    // ends — and so the error shown is the one the page itself read.
    const reread = page.waitForResponse((r) => r.url().endsWith("/api/config") && r.request().method() === "GET");
    await win.getByRole("button", { name: target.title, exact: true }).click();
    await reread;

    await expect(win.getByTestId("settings-load-error")).toContainText("is damaged (not valid JSON)");
  });

  test("Settings → Voice shows a damaged voice config instead of loading forever", async ({ page }) => {
    await page.route("**/api/voice", (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "voice settings file voice-config.json is damaged (not valid JSON)" }),
      });
    });
    const win = await openSettings(page);
    await win.getByRole("button", { name: "Voice", exact: true }).click();

    await expect(win.getByTestId("voice-config-error")).toContainText("voice-config.json is damaged");
  });
});

// Settings → Services showed none of its failures either: `loadServices`
// ignored the response status and `refresh` swallowed any error ("keep showing
// the last known list" — i.e. "No services installed."), Start/Stop/Restart
// never read the response (a refused start — a reserved port — showed
// nothing), and the live-update stream reconnected silently forever.
test.describe("Settings — Services shows its failures", () => {
  const PROBE_SERVICE = {
    id: "probe-svc",
    manifest: { id: "probe-svc", name: "Probe Service", version: "1.0.0", entry: "index.js" },
    state: "stopped",
    installed: true,
    restartCount: 0,
    boundPort: null,
    boundHost: null,
  };

  async function openServices(page: Page) {
    const win = await openSettings(page);
    await win.getByRole("button", { name: "Services", exact: true }).click();
    return win;
  }

  test("a failed load is shown as an error, not as 'No services installed'", async ({ page }) => {
    await page.route("**/api/services", (route) =>
      route.request().method() !== "GET"
        ? route.continue()
        : route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ services: [], error: "service registry unavailable" }) }),
    );
    const win = await openServices(page);

    await expect(win.getByTestId("services-error")).toContainText("service registry unavailable");
    await expect(win.getByText("No services installed.")).toHaveCount(0);
  });

  test("a refused start says why", async ({ page }) => {
    await page.route("**/api/services", (route) =>
      route.request().method() !== "GET"
        ? route.continue()
        : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ services: [PROBE_SERVICE] }) }),
    );
    await page.route("**/api/services/probe-svc", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "port 3001 is reserved for BOS previews" }) }),
    );
    const win = await openServices(page);

    await win.getByTitle("Start", { exact: true }).click();

    await expect(win.getByTestId("services-error")).toContainText("port 3001 is reserved for BOS previews");
  });

  test("an interrupted live-update stream is shown while it reconnects", async ({ page }) => {
    await page.route("**/api/services/events**", (route) =>
      route.fulfill({ status: 503, contentType: "text/plain", body: "unavailable" }),
    );
    const win = await openServices(page);

    await expect(win.getByTestId("services-live-error")).toContainText("HTTP 503");
  });
});
