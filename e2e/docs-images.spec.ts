import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// The render path for documentation screenshots.
//
// Every image in every docs page was a broken icon: a page's relative
// `![x](../../assets/x.png)` was rendered verbatim into the desktop document at
// `/`, where it resolved to `/assets/x.png` — and nothing served docs/assets/**
// in the first place.
//
// This has to be an e2e. The url rewriting is unit-tested
// (tests/apps/docs-asset-url.test.ts) and so is the route
// (tests/apps/docs-asset-route.test.ts), but the thing that actually broke
// spans both plus a third party: whether `urlTransform` survives CopilotKit's
// `...rest` spread into react-markdown. Nothing below the browser can see a
// decorative <img> that loaded zero bytes.
//
// Fixtures are the repo's own git-tracked docs/, not seeded runtime state.

/** naturalWidth is 0 for an image that failed to load — the check an
 *  `alt`-text or `src`-attribute assertion cannot make. */
async function naturalWidths(win: Locator): Promise<number[]> {
  return win.locator("article img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).naturalWidth));
}

async function openDocsPage(page: Page, pageTitle: RegExp): Promise<Locator> {
  await page.getByText("Docs", { exact: true }).first().dblclick({ timeout: 20000 });
  const win = page.getByTestId("window-docs");
  await expect(win).toBeVisible({ timeout: 20000 });
  // The tree renders fully expanded, so the page button is reachable directly.
  await win.getByRole("button", { name: pageTitle }).click({ timeout: 20000 });
  return win;
}

test.describe("Docs app images", () => {
  test("a page's screenshots load as real pixels, not broken images", async ({ page }) => {
    // The marketplace tutorial is the longest-standing page with screenshots —
    // it shipped with ten of them, none of which had ever rendered.
    const win = await openDocsPage(page, /^Tutorial: Using the Marketplace$/);

    const firstImage = win.locator("article img").first();
    await expect(firstImage).toBeVisible({ timeout: 20000 });
    // src was rewritten to the route that serves docs assets…
    await expect(firstImage).toHaveAttribute("src", /^\/api\/docs\/asset\/assets\//);
    // …and the bytes actually arrived.
    await expect.poll(() => naturalWidths(win).then((w) => w[0] ?? 0), { timeout: 20000 }).toBeGreaterThan(0);
  });

  test("every image on a page loads, not just the first", async ({ page }) => {
    const win = await openDocsPage(page, /^Setup wizard$/);
    await expect(win.locator("article img").first()).toBeVisible({ timeout: 20000 });

    await expect
      .poll(
        async () => {
          const widths = await naturalWidths(win);
          if (widths.length === 0) return "no images found";
          const broken = widths.filter((w) => w === 0).length;
          return broken === 0 ? "all loaded" : `broken: ${broken}/${widths.length}`;
        },
        { timeout: 30000 },
      )
      .toBe("all loaded");
  });
});
