import { test, expect } from "./fixtures";
import type { Locator, Page } from "@playwright/test";
import { startModelStub, type ModelStub, type CountStubReply } from "../tests/agent/_model-stub";

// Settings → AI Provider → Token counting, end to end (022 Amendment A,
// FR-022; mockup.html screens 1–5).
//
//   npm run test:e2e -- e2e/022-token-counting-setting.spec.ts
//
// The unit tests prove the route, the stored setting and the Test verdict.
// Only a browser can prove what the subsection SHOWS — its header status after
// Test connection, the failure paragraph under On, and that the mode select
// reaches provider.json and comes back (AGENTS.md §1.4: "the UI shows X" is a
// claim about pixels).
//
// The stub is a loopback server this test owns; it answers the standard
// counting endpoint as the test scripts it. SERIAL: every test repoints the
// instance-wide provider.

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 1000 } });

let stub: ModelStub;
let count: () => CountStubReply = () => ({ tokens: 12 });
let previousProvider: Record<string, unknown> | undefined;

test.beforeAll(async ({ request }) => {
  stub = await startModelStub(() => ({ text: ["OK"] }), { count: () => count() });
  previousProvider = ((await (await request.get("/api/agent/provider")).json()) as { config?: Record<string, unknown> }).config;
  const pointed = await request.patch("/api/agent/provider", {
    data: { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "stub-key", model: "stub-model", maxTokens: 512, tokenCounting: null },
  });
  expect(pointed.ok(), await pointed.text()).toBe(true);
});

test.afterAll(async ({ request }) => {
  if (previousProvider) {
    await request.patch("/api/agent/provider", {
      data: {
        provider: previousProvider.provider,
        baseUrl: previousProvider.baseUrl ?? "",
        model: previousProvider.model,
        maxTokens: previousProvider.maxTokens ?? null,
        tokenCounting: previousProvider.tokenCounting ?? null,
      },
    });
  }
  await stub?.close();
});

async function openAiProvider(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click({ timeout: 20_000 });
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible({ timeout: 20_000 });
  await win.getByRole("button", { name: "AI Provider" }).click();
  await expect(win.getByTestId("provider-token-counting")).toBeVisible({ timeout: 20_000 });
  return win;
}

async function testConnection(page: Page, win: Locator): Promise<void> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/agent/provider/test") && r.request().method() === "POST", { timeout: 60_000 }),
    win.getByRole("button", { name: "Test connection" }).click(),
  ]);
  expect(res.ok(), await res.text()).toBe(true);
}

async function save(page: Page, win: Locator): Promise<unknown> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/agent/provider") && r.request().method() === "PATCH"),
    win.getByRole("button", { name: "Save", exact: true }).click(),
  ]);
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { config: { tokenCounting?: unknown } }).config.tokenCounting;
}

test("Test connection against a counting endpoint shows 'supported' and the probe's count (screen 1)", async ({ page }) => {
  count = () => ({ tokens: 1038 });
  const win = await openAiProvider(page);
  await testConnection(page, win);
  await expect(win.getByTestId("provider-counting-status")).toHaveText(/counting: supported/);
  await expect(win.getByText("1,038 tokens")).toBeVisible();
  await expect(win.getByText("POST /v1/responses/input_tokens")).toBeVisible();
});

test("an endpoint that answers 404 shows 'not supported — estimating' (screen 3)", async ({ page }) => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  const win = await openAiProvider(page);
  await testConnection(page, win);
  await expect(win.getByTestId("provider-counting-status")).toHaveText(/not supported by this endpoint — estimating/);
});

test("On, saved and reloaded; a 404 then shows 'failed' and says every turn will fail (screen 4)", async ({ page }) => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  const win = await openAiProvider(page);
  await win.getByTestId("provider-token-counting").selectOption("on");
  expect(await save(page, win)).toBe("on");

  await page.reload();
  const again = await openAiProvider(page);
  await expect(again.getByTestId("provider-token-counting")).toHaveValue("on");
  await testConnection(page, again);
  await expect(again.getByTestId("provider-counting-status")).toHaveText(/counting: failed/);
  await expect(again.getByTestId("provider-counting-error")).toContainText("every turn will fail");
});

test("Off: the header says so, and Test connection does not ask (screen 5)", async ({ page }) => {
  const win = await openAiProvider(page);
  await win.getByTestId("provider-token-counting").selectOption("off");
  expect(await save(page, win)).toBe("off");
  const before = stub.countRequests.length;
  await testConnection(page, win);
  await expect(win.getByTestId("provider-counting-status")).toHaveText(/counting: off — estimating/);
  expect(stub.countRequests.length).toBe(before);
});
