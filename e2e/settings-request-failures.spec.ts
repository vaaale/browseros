import { test, expect, type Page, type Locator } from "./fixtures";

// A settings page whose request fails says so, with the cause (found by 057
// T059, moving these pages off their inline "newest request" counters):
//
//   - the setup wizard's model list wrote `.catch(() => {})`: a provider that
//     refused showed an empty list and nothing else;
//   - Settings → Dev Harness wrote it twice. A config that failed to load was
//     read as "nothing stored", so the tab drew its defaults as the user's
//     settings — and Save then wrote them over the real ones. Credentials that
//     could not be read all showed NOT SET;
//   - and it never checked a save's status: a refused save still said "Saved".
//   - Settings → Build Studio had the same three: defaults drawn over a failed
//     load, a save it never checked, and a method list that could not be read
//     shown as one with no packs in it.
//
//   npm run test:e2e -- e2e/settings-request-failures.spec.ts
//
// Every failure here is a stubbed response; nothing is written.

const refuse = (message: string) => ({ status: 500, contentType: "application/json", body: JSON.stringify({ error: message }) });

/** `beforeOpen` runs once the tab list has loaded — Settings builds that list
 *  from the same GET /api/config the tabs read — and before the tab mounts:
 *  Settings reopens on the tab it last showed, so another tab is shown first
 *  and this one mounts anew. */
async function openSettingsTab(page: Page, name: string, beforeOpen?: () => Promise<void>): Promise<Locator> {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  const tab = win.getByRole("button", { name, exact: true });
  await expect(tab).toBeVisible({ timeout: 20000 });
  await win.getByRole("button", { name: "Appearance", exact: true }).click();
  await expect(win.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
  await beforeOpen?.();
  await tab.click();
  return win;
}

test("the setup wizard says why the model list could not be fetched", async ({ page }) => {
  await page.route("**/api/system/setup", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ firstRun: true }) }) : route.continue(),
  );
  await page.route("**/api/agent/provider/models*", (route) => route.fulfill(refuse("HTTP 401: invalid x-api-key")));
  await page.reload();
  await expect(page.getByText("Couldn't fetch models: HTTP 401: invalid x-api-key")).toBeVisible({ timeout: 20000 });
});

test("Dev Harness says why its settings could not be loaded, and offers no defaults to save over them", async ({ page }) => {
  const win = await openSettingsTab(page, "Dev Harness", () =>
    page.route("**/api/config", (route) => (route.request().method() === "GET" ? route.fulfill(refuse("config store unreadable")) : route.continue())),
  );
  await expect(win.getByText("Could not load the Dev Harness settings: config store unreadable")).toBeVisible({ timeout: 20000 });
  await expect(win.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
});

test("Dev Harness says the stored credentials could not be read, rather than that none are set", async ({ page }) => {
  await page.route("**/api/dev-harness/credentials", (route) =>
    route.request().method() === "GET" ? route.fulfill(refuse("credentials dir unreadable")) : route.continue(),
  );
  const win = await openSettingsTab(page, "Dev Harness");
  await expect(win.getByText("Could not read which credentials are stored: credentials dir unreadable")).toBeVisible({ timeout: 20000 });
});

test("Dev Harness says a refused save was not saved", async ({ page }) => {
  await page.route("**/api/config", (route) => (route.request().method() === "PATCH" ? route.fulfill(refuse("namespace is read-only")) : route.continue()));
  const win = await openSettingsTab(page, "Dev Harness");
  await win.getByRole("button", { name: "Save", exact: true }).click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
  await expect(win.getByRole("button", { name: "Saved", exact: true })).toHaveCount(0);
});

test("Dev Harness says a refused credential was not saved", async ({ page }) => {
  await page.route("**/api/dev-harness/credentials", (route) =>
    route.request().method() === "POST" ? route.fulfill(refuse("credential is not valid JSON")) : route.continue(),
  );
  const win = await openSettingsTab(page, "Dev Harness");
  const field = win.getByPlaceholder(/Paste (new content to replace the stored credential|credential content)…/).first();
  await field.fill("{not json");
  await win.getByRole("button", { name: "Save credential" }).first().click();
  await expect(win.getByText("Not saved: credential is not valid JSON")).toBeVisible({ timeout: 20000 });
});

test("Build Studio settings say why they could not be loaded, and offer no defaults to save over them", async ({ page }) => {
  const win = await openSettingsTab(page, "Build Studio", () =>
    page.route("**/api/config", (route) => (route.request().method() === "GET" ? route.fulfill(refuse("config store unreadable")) : route.continue())),
  );
  await expect(win.getByText("Could not load the Build Studio settings: config store unreadable")).toBeVisible({ timeout: 20000 });
  await expect(win.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
});

test("Build Studio settings say the method packs could not be listed", async ({ page }) => {
  await page.route("**/api/methods", (route) => route.fulfill(refuse("pack registry unreadable")));
  const win = await openSettingsTab(page, "Build Studio");
  await expect(win.getByText("Could not list the method packs: pack registry unreadable")).toBeVisible({ timeout: 20000 });
});

test("Build Studio settings say a refused save was not saved", async ({ page }) => {
  await page.route("**/api/config", (route) => (route.request().method() === "PATCH" ? route.fulfill(refuse("namespace is read-only")) : route.continue()));
  const win = await openSettingsTab(page, "Build Studio");
  await win.getByRole("button", { name: "Save", exact: true }).click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
  await expect(win.getByRole("button", { name: "Saved", exact: true })).toHaveCount(0);
});

// Every tab below drew its defaults when its settings could not be read, as
// the user's own — the next change or Save wrote them over the real ones.
for (const title of ["Data Isolation", "Context Compaction", "Command Execution", "Self Improvement"]) {
  test(`${title} says why its settings could not be loaded, and draws no form to save over them`, async ({ page }) => {
    const win = await openSettingsTab(page, title, () =>
      page.route("**/api/config", (route) => (route.request().method() === "GET" ? route.fulfill(refuse("config store unreadable")) : route.continue())),
    );
    await expect(win.getByText(`Could not load the ${title} settings: config store unreadable`)).toBeVisible({ timeout: 20000 });
    await expect(win.locator("input, select, textarea")).toHaveCount(0);
  });
}

// Settings → Logs is a log viewer with its settings below it. Both halves
// swallowed: settings it could not read made the form vanish without a word,
// a log it could not read showed "No records.", and a refused save said "Saved".
test("Logs says why its settings could not be loaded, and draws no settings form", async ({ page }) => {
  const win = await openSettingsTab(page, "Logs", () =>
    page.route("**/api/config", (route) => (route.request().method() === "GET" ? route.fulfill(refuse("config store unreadable")) : route.continue())),
  );
  await expect(win.getByText("Could not load the Logs settings: config store unreadable")).toBeVisible({ timeout: 20000 });
  await expect(win.getByText("capture frontend")).toHaveCount(0);
});

test("Logs says the log could not be read, rather than that it is empty", async ({ page }) => {
  await page.route(/\/api\/logs\?(?!sessions)/, (route) => route.fulfill(refuse("log store unreachable")));
  const win = await openSettingsTab(page, "Logs");
  await expect(win.getByText("Could not read the log: log store unreachable")).toBeVisible({ timeout: 20000 });
  await expect(win.getByText("No records.")).toHaveCount(0);
});

test("Logs says a refused settings save was not saved", async ({ page }) => {
  await page.route("**/api/config", (route) => (route.request().method() === "PATCH" ? route.fulfill(refuse("namespace is read-only")) : route.continue()));
  const win = await openSettingsTab(page, "Logs");
  await win.getByRole("button", { name: "Save", exact: true }).click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
});

test("Context Compaction says a refused change was not saved", async ({ page }) => {
  await page.route("**/api/config", (route) => (route.request().method() === "PATCH" ? route.fulfill(refuse("namespace is read-only")) : route.continue()));
  const win = await openSettingsTab(page, "Context Compaction");
  await win.getByRole("checkbox").first().click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
});

const refusePatches = (page: Page) =>
  page.route("**/api/config", (route) => (route.request().method() === "PATCH" ? route.fulfill(refuse("namespace is read-only")) : route.continue()));

test("Data Isolation says a refused choice was not saved, and keeps the stored one selected", async ({ page }) => {
  await refusePatches(page);
  const win = await openSettingsTab(page, "Data Isolation");
  const copy = win.getByRole("radio").last(); // "Full copy" — always available
  await expect(copy).toBeVisible({ timeout: 20000 });
  const before = await win.getByRole("radio").evaluateAll((radios) => radios.findIndex((r) => (r as HTMLInputElement).checked));
  await copy.click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
  expect(await win.getByRole("radio").evaluateAll((radios) => radios.findIndex((r) => (r as HTMLInputElement).checked))).toBe(before);
});

test("Command Execution says a refused save was not saved", async ({ page }) => {
  await refusePatches(page);
  const win = await openSettingsTab(page, "Command Execution");
  await win.getByRole("button", { name: "Save", exact: true }).click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
});

test("Self Improvement says a refused change was not saved", async ({ page }) => {
  await refusePatches(page);
  const win = await openSettingsTab(page, "Self Improvement");
  await win.getByRole("checkbox").first().click();
  await expect(win.getByText("Not saved: namespace is read-only").first()).toBeVisible({ timeout: 20000 });
});

// Settings → Versions read every Supervisor failure as "the Supervisor is not
// running" (only a 404 means that), and its git identity as blank when it
// could not be read — blank is "use the default", so Save reset it. The suite
// talks to the base server, where /__supervisor/* is a 404, so these tests
// stand in for the Supervisor.
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
async function standInForSupervisor(page: Page, state: () => ReturnType<typeof json> | ReturnType<typeof refuse> = () => json({ base: null, previews: [], serving: { role: "base" } })) {
  await page.route("**/__supervisor/state", (route) => route.fulfill(state()));
  await page.route("**/__supervisor/branches", (route) => route.fulfill(json({ branches: ["claude"], base: "claude" })));
}

test("Versions says the Supervisor's answer was a failure, not that it is absent", async ({ page }) => {
  await standInForSupervisor(page, () => refuse("state file damaged"));
  const win = await openSettingsTab(page, "Versions");
  await expect(win.getByText("Could not read the versions from the Supervisor: state file damaged")).toBeVisible({ timeout: 20000 });
  await expect(win.getByText("The Supervisor is not running", { exact: false })).toHaveCount(0);
});

test("Versions says the git identity could not be loaded, and offers no blank one to save", async ({ page }) => {
  await standInForSupervisor(page);
  const win = await openSettingsTab(page, "Versions", () =>
    page.route("**/api/config", (route) => (route.request().method() === "GET" ? route.fulfill(refuse("config store unreadable")) : route.continue())),
  );
  await expect(win.getByText("Could not load the git identity: config store unreadable")).toBeVisible({ timeout: 20000 });
  await expect(win.getByPlaceholder("bos@localhost")).toHaveCount(0);
});

test("Versions says a refused git identity was not saved", async ({ page }) => {
  await standInForSupervisor(page);
  await refusePatches(page);
  const win = await openSettingsTab(page, "Versions");
  await expect(win.getByPlaceholder("bos@localhost")).toBeVisible({ timeout: 20000 });
  await win.getByPlaceholder("bos@localhost").locator("xpath=following-sibling::button[1]").click();
  await expect(win.getByText("Not saved: namespace is read-only")).toBeVisible({ timeout: 20000 });
});
