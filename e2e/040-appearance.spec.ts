import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// 040-appearance-personalization — Settings → Appearance: wallpaper upload
// (US1), the UI transparency slider (US2) and the Frosted glass control (US3),
// plus the no-op regression that guards everyone who touches none of them.
//
// FILE NAME: `040-appearance.spec.ts`, not `040-appearance-personalization`,
// because `e2e/040-assistant-broker-capability.spec.ts` already claims the
// `040-` prefix and a `-g 040` style filter must not sweep both. This is
// tasks.md's T020 note, resolved as it prescribes.
//
// The suite runs against the developer's real data dir (see e2e/global-setup.ts),
// so every test snapshots the appearance settings, restores them in a `finally`,
// and deletes anything it uploaded.
//   npx playwright test e2e/040-appearance.spec.ts

const APPEARANCE_KEYS = ["wallpaper", "wallpaperFit", "uiOpacity", "frostedGlass", "frostedGlassBlur"] as const;

type Appearance = Record<(typeof APPEARANCE_KEYS)[number], unknown>;

async function readAppearance(request: APIRequestContext): Promise<Appearance> {
  const res = await request.get("/api/settings");
  expect(res.ok()).toBeTruthy();
  const { settings } = (await res.json()) as { settings: Record<string, unknown> };
  return Object.fromEntries(APPEARANCE_KEYS.map((k) => [k, settings[k]])) as Appearance;
}

async function writeAppearance(request: APIRequestContext, patch: Partial<Appearance>): Promise<void> {
  const res = await request.patch("/api/settings", { data: patch });
  expect(res.ok()).toBeTruthy();
}

/** Defaults = the pre-040 appearance. Frosted glass is ON at the baseline
 *  12px radius, which is exactly the `backdrop-blur-md` windows always had. */
const DEFAULTS = { uiOpacity: 100, frostedGlass: true, frostedGlassBlur: 12 };

async function openAppearanceTab(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Appearance", exact: true }).click();
  await expect(win.getByTestId("appearance-ui-opacity")).toBeVisible();
  return win;
}

/** The window chrome as the browser actually paints it: the title bar carries
 *  the chrome colour, the content area the app backdrop, the container the blur. */
async function chromeOf(page: Page, appId: string) {
  const container = page.getByTestId(`window-${appId}`);
  const titleBar = container.locator("> div").first();
  const content = page.getByTestId(`window-content-${appId}`);
  const style = (locator: ReturnType<Page["locator"]>, prop: string) =>
    locator.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
  return {
    titleBarBg: await style(titleBar, "background-color"),
    contentBg: await style(content, "background-color"),
    backdropFilter: await style(container, "backdrop-filter"),
  };
}

/** Alpha of a computed `rgb(...)`/`rgba(...)` — an opaque colour computes as rgb(). */
function alphaOf(color: string): number {
  const m = /rgba?\([^)]*?(?:,\s*([\d.]+))?\)\s*$/.exec(color.trim());
  return m?.[1] === undefined ? 1 : Number(m[1]);
}

/** Gaps between the switch knob and each edge of its track, as painted. The
 *  knob is the only child of the `aria-hidden` track inside the switch button. */
async function knobGaps(toggle: ReturnType<Page["getByTestId"]>) {
  const track = toggle.locator('span[aria-hidden="true"]');
  const knob = track.locator("span");
  const t = await track.boundingBox();
  const k = await knob.boundingBox();
  if (!t || !k) throw new Error("switch track/knob not rendered");
  return {
    left: +(k.x - t.x).toFixed(2),
    right: +(t.x + t.width - (k.x + k.width)).toFixed(2),
    top: +(k.y - t.y).toFixed(2),
    bottom: +(t.y + t.height - (k.y + k.height)).toFixed(2),
  };
}

test.describe("Settings → Appearance (040)", () => {
  // One at a time: every test here writes the ONE appearance setting (each
  // resets it to the defaults first), and run side by side one test's reset
  // replaced another's freshly uploaded wallpaper with "aurora" mid-test.
  test.describe.configure({ mode: "serial" });

  test("at default settings the window chrome is exactly the pre-feature chrome (SC-005)", async ({ page }) => {
    const before = await readAppearance(page.request);
    try {
      await writeAppearance(page.request, DEFAULTS);
      await page.reload();
      await page.getByTestId("dock-files").click();
      await expect(page.getByTestId("window-files")).toBeVisible();

      const chrome = await chromeOf(page, "files");
      // bg-[#15171e]/95, bg-[#0f1117] and backdrop-blur-md, as they were.
      expect(chrome.titleBarBg).toBe("rgba(21, 23, 30, 0.95)");
      expect(chrome.contentBg).toBe("rgb(15, 17, 23)");
      expect(chrome.backdropFilter).toBe("blur(12px)");
    } finally {
      await writeAppearance(page.request, before);
    }
  });

  test("uploading an image makes it the wallpaper, and a non-image is refused (US1)", async ({ page }) => {
    const before = await readAppearance(page.request);
    // A 1x1 PNG — the smallest thing the upload endpoint will accept as an image.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const name = `e2e-wallpaper-${Date.now()}.png`;
    let uploadedPath: string | undefined;
    try {
      const win = await openAppearanceTab(page);
      await win.getByTestId("appearance-upload-input").setInputFiles({ name, mimeType: "image/png", buffer: png });

      // The wallpaper pointer is whatever path the server said it wrote.
      await expect
        .poll(async () => ((await readAppearance(page.request)).wallpaper as string))
        .toContain("/Pictures/wallpapers/");
      uploadedPath = (await readAppearance(page.request)).wallpaper as string;
      expect(uploadedPath).toContain(name.replace(".png", ""));

      const listed = await page.request
        .get(`/api/fs?op=list&path=${encodeURIComponent("/Pictures/wallpapers")}`)
        .then((r) => r.json());
      expect((listed.entries as { path: string }[]).map((e) => e.path)).toContain(uploadedPath);

      // The desktop renders it through the existing wallpaperToCss path.
      await expect(page.getByTestId("desktop")).toHaveCSS("background-image", new RegExp("/api/fs/raw"));

      // Rejection: a non-image never reaches the server and never moves the pointer.
      await win
        .getByTestId("appearance-upload-input")
        .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not an image") });
      await expect(win.getByTestId("appearance-upload-error")).toBeVisible();
      expect((await readAppearance(page.request)).wallpaper).toBe(uploadedPath);

      // A built-in gradient replaces it; the uploaded file stays on disk (US1 scenario 2).
      await win.getByTitle("Dusk").click();
      await expect.poll(async () => (await readAppearance(page.request)).wallpaper).toBe("dusk");
      const stillThere = await page.request
        .get(`/api/fs?op=list&path=${encodeURIComponent("/Pictures/wallpapers")}`)
        .then((r) => r.json());
      expect((stillThere.entries as { path: string }[]).map((e) => e.path)).toContain(uploadedPath);
    } finally {
      if (uploadedPath) await page.request.post("/api/fs", { data: { op: "delete", path: uploadedPath } });
      await writeAppearance(page.request, before);
    }
  });

  test("the transparency slider makes the chrome see-through, with a floor, and it persists (US2)", async ({ page }) => {
    const before = await readAppearance(page.request);
    try {
      await writeAppearance(page.request, DEFAULTS);
      await page.reload();
      const win = await openAppearanceTab(page);

      const slider = win.getByTestId("appearance-ui-opacity");
      const saved = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await slider.fill("70");
      await saved;

      // FLOOR + (native - FLOOR) * 0.7, per src/os/chrome.ts.
      const chrome = await chromeOf(page, "settings");
      expect(alphaOf(chrome.contentBg)).toBeCloseTo(0.45 + 0.55 * 0.7, 2);
      expect(alphaOf(chrome.titleBarBg)).toBeCloseTo(0.45 + 0.5 * 0.7, 2);

      // Persisted: the value survives a reload and is re-applied to the chrome.
      await page.reload();
      const reopened = await openAppearanceTab(page);
      expect(alphaOf((await chromeOf(page, "settings")).contentBg)).toBeCloseTo(0.45 + 0.55 * 0.7, 2);
      await expect(reopened.getByTestId("appearance-ui-opacity")).toHaveValue("70");

      // The floor holds at the bottom of the slider — never fully transparent.
      const floored = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await reopened.getByTestId("appearance-ui-opacity").fill("0");
      await floored;
      expect(alphaOf((await chromeOf(page, "settings")).contentBg)).toBeCloseTo(0.45, 2);
    } finally {
      await writeAppearance(page.request, before);
    }
  });

  test("frosted glass gates the chrome's blur, composes with transparency, and persists (US3)", async ({ page }) => {
    // REGRESSION (design.md rev 3): the toggle used to do nothing visible. Off
    // fell back to the baseline 12px, so off and on-at-the-12px-default were
    // the same pixels and only the blur slider appeared/disappeared. This test
    // therefore starts from OFF and proves each transition CHANGES the paint.
    const before = await readAppearance(page.request);
    try {
      await writeAppearance(page.request, { ...DEFAULTS, uiOpacity: 70, frostedGlass: false });
      await page.reload();
      const win = await openAppearanceTab(page);

      // Off means no backdrop blur at all — not a fallback radius.
      let chrome = await chromeOf(page, "settings");
      expect(chrome.backdropFilter).toBe("none");
      const alphasWhenOff = { content: alphaOf(chrome.contentBg), titleBar: alphaOf(chrome.titleBarBg) };
      expect(alphasWhenOff.content).toBeCloseTo(0.45 + 0.55 * 0.7, 2);
      await expect(win.getByTestId("appearance-frosted-blur")).toHaveCount(0);

      // On at the default radius is the 12px the chrome has always had.
      const toggled = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await win.getByTestId("appearance-frosted-toggle").click();
      await toggled;
      const blur = win.getByTestId("appearance-frosted-blur");
      await expect(blur).toBeVisible();
      await expect(blur).toHaveValue("12");
      chrome = await chromeOf(page, "settings");
      expect(chrome.backdropFilter).toBe("blur(12px)");

      // The slider owns the radius from there.
      const savedBlur = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await blur.fill("18");
      await savedBlur;
      chrome = await chromeOf(page, "settings");
      expect(chrome.backdropFilter).toBe("blur(18px)");
      // Composition: neither toggling nor re-radiusing disturbs the alphas (US3).
      expect(alphaOf(chrome.contentBg)).toBeCloseTo(alphasWhenOff.content, 2);
      expect(alphaOf(chrome.titleBarBg)).toBeCloseTo(alphasWhenOff.titleBar, 2);

      // Restart restores both the toggle and the radius (FR-011).
      await page.reload();
      const reopened = await openAppearanceTab(page);
      expect((await chromeOf(page, "settings")).backdropFilter).toBe("blur(18px)");
      await expect(reopened.getByTestId("appearance-frosted-toggle")).toHaveAttribute("aria-checked", "true");
      await expect(reopened.getByTestId("appearance-frosted-blur")).toHaveValue("18");

      // ...and switching it back off removes the blur again, live.
      const off = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await reopened.getByTestId("appearance-frosted-toggle").click();
      await off;
      expect((await chromeOf(page, "settings")).backdropFilter).toBe("none");
    } finally {
      await writeAppearance(page.request, before);
    }
  });

  // Shared-switch regression (src/components/ui/Switch.tsx). Every BOS toggle
  // used to write its knob as `absolute top-0.5 h-4 w-4 translate-x-4` with NO
  // `left`, so the knob started from its static position — which a <button>
  // centres — and the on-state knob rendered 14px PAST the right end of its
  // 36px track. Class-name assertions could not see it; only a layout engine
  // can. Measured here on the real control, in both states.
  test("the switch knob sits inside its track, symmetrically, in both states", async ({ page }) => {
    const before = await readAppearance(page.request);
    try {
      await writeAppearance(page.request, { ...DEFAULTS, frostedGlass: false });
      await page.reload();
      const win = await openAppearanceTab(page);
      const toggle = win.getByTestId("appearance-frosted-toggle");

      await expect(toggle).toHaveAttribute("aria-checked", "false");
      const off = await knobGaps(toggle);
      expect(off.left).toBeGreaterThan(0);
      expect(off.right).toBeGreaterThan(0);
      expect(off.top).toBe(off.bottom);
      expect(off.top).toBe(off.left);

      const toggled = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
      await toggle.click();
      await toggled;
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      // The knob slides (transition-transform): its resting place is the
      // contract, not wherever it is the instant the state flips.
      await expect.poll(async () => (await knobGaps(toggle)).right).toBe(off.left);
      const on = await knobGaps(toggle);
      expect(on.right).toBeGreaterThan(0);
      expect(on.top).toBe(on.bottom);
      // On is the mirror image of off: the knob rests against the far edge with
      // the same gap it had against the near one.
      expect(on.right).toBe(off.left);
      expect(on.left).toBe(off.right);
    } finally {
      await writeAppearance(page.request, before);
    }
  });
});
