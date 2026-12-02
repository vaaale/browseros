import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// 056 FR-012: Settings → AI Provider offers "Continue a cut-off reply up to N
// times" — 0 = never; blank = the endpoint's default, which the placeholder
// states for the endpoint being edited (0 for OpenAI's own API, 3 otherwise).
// And M4: a provider-settings load that fails is SHOWN — the form used to stay
// on "Loading provider settings…" forever, its cause discarded by
// `.catch(() => {})`.
//
//   npm run test:e2e -- e2e/056-provider-continuations-setting.spec.ts
//
// The rig serves the committed HEAD (docs/dev/testing.md).

async function openAiProvider(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible({ timeout: 20_000 });
  await win.getByRole("button", { name: "AI Provider" }).click();
  return win;
}

const field = (win: ReturnType<Page["getByTestId"]>) => win.locator('label:has-text("Continue a cut-off reply") + input');
// The provider's own Base URL — the Embeddings subsection has one too.
const baseUrl = (win: ReturnType<Page["getByTestId"]>) => win.locator('label:has-text("Base URL") + input').first();

/** Click Save and return what the PATCH sent and what the server answered
 *  with — so a lost value says which half lost it (one full run read back
 *  `undefined` after "Saved.", and never again in 74 targeted runs). */
async function save(page: Page, win: ReturnType<Page["getByTestId"]>): Promise<{ sent: unknown; stored: unknown }> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/agent/provider") && r.request().method() === "PATCH"),
    win.getByRole("button", { name: "Save", exact: true }).click(),
  ]);
  expect(res.ok(), await res.text()).toBe(true);
  const sent = (res.request().postDataJSON() as { maxContinuations?: unknown }).maxContinuations;
  const stored = ((await res.json()) as { config: { maxContinuations?: unknown } }).config.maxContinuations;
  return { sent, stored };
}

test("the field states the endpoint's default, and a value saves and clears", async ({ page }) => {
  const win = await openAiProvider(page);
  const input = field(win);
  await expect(input).toBeVisible();

  // The placeholder follows the DRAFT endpoint.
  await win.locator("select").first().selectOption("anthropic");
  await expect(input).toHaveAttribute("placeholder", /up to 3 times \(default\)/);
  await win.locator("select").first().selectOption("openai");
  await baseUrl(win).fill("");
  await expect(input).toHaveAttribute("placeholder", /never \(default for this endpoint\)/);
  await baseUrl(win).fill("http://localhost:1234/v1");
  await expect(input).toHaveAttribute("placeholder", /up to 3 times \(default\)/);

  // Back to what is saved, then set 2 and save.
  await page.reload();
  const win2 = await openAiProvider(page);
  await field(win2).fill("2");
  const saving = await save(page, win2);
  expect(saving.sent, "the form sends what was typed").toBe(2);
  expect(saving.stored, "the server answers with it stored").toBe(2);
  await expect(win2.getByText("Saved.")).toBeVisible();
  const saved = (await (await page.request.get("/api/agent/provider")).json()) as { config: { maxContinuations?: number } };
  expect(saved.config.maxContinuations, "and a later read still has it").toBe(2);

  // Cleared: the default again.
  await field(win2).fill("");
  const clearing = await save(page, win2);
  expect(clearing.sent).toBeNull();
  expect(clearing.stored).toBeUndefined();
  await expect(win2.getByText("Saved.")).toBeVisible();
  const cleared = (await (await page.request.get("/api/agent/provider")).json()) as { config: { maxContinuations?: number } };
  expect(cleared.config.maxContinuations).toBeUndefined();
});

test("a provider-settings load that fails says why instead of loading forever", async ({ page }) => {
  await page.route("**/api/agent/provider", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "probe cause" }) })
      : route.continue(),
  );
  const win = await openAiProvider(page);
  await expect(win.getByText("Could not load the provider settings: probe cause")).toBeVisible();
  await expect(win.getByText("Loading provider settings…")).toHaveCount(0);
});
