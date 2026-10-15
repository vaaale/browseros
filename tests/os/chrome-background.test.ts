// 040-appearance-personalization — the pure chrome-appearance helper
// (src/os/chrome.ts), which is the single source of truth for the readability
// floor, the per-surface alpha mapping and the frosted-glass blur (design.md
// ADR-2: no caller may re-derive this math).
//
// The load-bearing case is the FIRST test: at default settings the helper must
// reproduce Window.tsx's PRE-FEATURE hard-coded values exactly —
//   container/title bar  bg-[#15171e]/95  -> rgba(21, 23, 30, 0.95)
//   content area         bg-[#0f1117]     -> rgba(15, 17, 23, 1)
//   container            backdrop-blur-md -> blur(12px)
// That is FR-013 / SC-005 (and tasks.md's T006 no-op checkpoint) in checkable
// form: a user who never touches the new controls must see no change at all.
//
// REGRESSION (design.md rev 3): frosted glass shipped as a no-op switch. The
// helper computed
//   const radius = settings.frostedGlass ? clamp(blur, 0, 24) : BASELINE_CHROME_BLUR
// so OFF rendered blur(12px) and ON at the 12px default rendered blur(12px) —
// two identical states. The toggle only revealed the blur slider; it never
// toggled anything. The corrected contract is a true on/off gate: ON ->
// blur(<radius>px), OFF -> no backdrop-filter at all, with the DEFAULT now ON
// at 12px so the no-op-at-defaults guarantee above still holds.
//   npm run test:unit -- tests/os/chrome-background.test.ts
import { test, expect } from "@playwright/test";
import {
  chromeBackground,
  CHROME_OPACITY_FLOOR,
  BASELINE_CHROME_BLUR,
  WALLPAPER_DIR,
  type ChromeSettings,
} from "../../src/os/chrome";

/** Defaults = the pre-040 appearance. Frosted glass is ON at the baseline
 *  radius, which is precisely what `backdrop-blur-md` always gave the window. */
const DEFAULTS: ChromeSettings = { uiOpacity: 100, frostedGlass: true, frostedGlassBlur: 12 };

/** Pull the alpha out of an `rgba(r, g, b, a)` (possibly the last layer of a
 *  multi-layer `background` shorthand), the way a browser's computed style
 *  would. Kept dumb on purpose — it must not mirror the helper's own math. */
function alphaOf(background: string): number {
  const m = [...background.matchAll(/rgba\(\s*[\d\s,.]+?,\s*([\d.]+)\s*\)/g)];
  expect(m.length).toBeGreaterThan(0);
  return Number(m[m.length - 1][1]);
}

test("at default settings the chrome is byte-for-byte today's appearance (FR-013/SC-005)", () => {
  const chrome = chromeBackground(DEFAULTS);
  expect(chrome.background).toContain("rgba(21, 23, 30, 0.95)");
  expect(chrome.contentBackground).toBe("rgba(15, 17, 23, 1)");
  expect(chrome.backdropFilter).toBe(`blur(${BASELINE_CHROME_BLUR}px)`);
});

test("the title-bar surface keeps its white/5 tint layer over the base colour", () => {
  // Window.tsx's title bar is `bg-white/5` OVER the container's background;
  // once the base colour becomes an inline style the class can no longer sit
  // on top of it, so the tint travels with the surface as its own layer.
  const chrome = chromeBackground(DEFAULTS);
  expect(chrome.background).toContain("rgba(255, 255, 255, 0.05)");
});

test("uiOpacity interpolates each surface from its native alpha down to the floor (FR-007)", () => {
  const chrome = chromeBackground({ ...DEFAULTS, uiOpacity: 70 });
  // content: FLOOR + (1 - FLOOR) * 0.7  — the spec's mapping, its base is opaque
  expect(alphaOf(chrome.contentBackground)).toBeCloseTo(0.45 + 0.55 * 0.7, 3);
  // container: same line, from its own native 0.95
  expect(alphaOf(chrome.background)).toBeCloseTo(0.45 + 0.5 * 0.7, 3);
});

test("uiOpacity 0 lands exactly on the readability floor, never fully transparent (FR-008/SC-006)", () => {
  const chrome = chromeBackground({ ...DEFAULTS, uiOpacity: 0 });
  expect(alphaOf(chrome.background)).toBeCloseTo(CHROME_OPACITY_FLOOR, 3);
  expect(alphaOf(chrome.contentBackground)).toBeCloseTo(CHROME_OPACITY_FLOOR, 3);
});

test("out-of-range or missing values are clamped to the usable band", () => {
  expect(alphaOf(chromeBackground({ ...DEFAULTS, uiOpacity: 400 }).contentBackground)).toBeCloseTo(1, 3);
  expect(alphaOf(chromeBackground({ ...DEFAULTS, uiOpacity: -50 }).contentBackground)).toBeCloseTo(CHROME_OPACITY_FLOOR, 3);
  // Settings persisted before this feature have none of the three fields, so
  // each one falls back to its default — including frosted glass being ON,
  // which is what keeps such a user on exactly the chrome they already had.
  const legacy = chromeBackground({} as ChromeSettings);
  expect(legacy.contentBackground).toBe("rgba(15, 17, 23, 1)");
  expect(legacy.backdropFilter).toBe(`blur(${BASELINE_CHROME_BLUR}px)`);
});

test("frosted glass is a true on/off gate: off removes the blur entirely (FR-010, rev 3)", () => {
  // The bug this file exists to prevent: `false` must NOT fall back to the
  // baseline radius, or off and on-at-default are the same pixels and the
  // switch does nothing.
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: false }).backdropFilter).toBeUndefined();
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: false, frostedGlassBlur: 20 }).backdropFilter).toBeUndefined();
  // ...and the two states the user actually flips between must differ.
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: true }).backdropFilter).not.toBe(
    chromeBackground({ ...DEFAULTS, frostedGlass: false }).backdropFilter,
  );
});

test("frosted glass hands the blur radius to the user, clamped to 0-24px (FR-009/FR-010)", () => {
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: true, frostedGlassBlur: 20 }).backdropFilter).toBe("blur(20px)");
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: true, frostedGlassBlur: 99 }).backdropFilter).toBe("blur(24px)");
  // Frosted glass ON at 0px is the user explicitly asking for no blur — drop the
  // filter entirely rather than paying for a no-op compositing layer.
  expect(chromeBackground({ ...DEFAULTS, frostedGlass: true, frostedGlassBlur: 0 }).backdropFilter).toBeUndefined();
});

test("frosted glass does not touch the surface alphas — the two controls compose (US3)", () => {
  const off = chromeBackground({ ...DEFAULTS, uiOpacity: 70, frostedGlass: false });
  const frosted = chromeBackground({ ...DEFAULTS, uiOpacity: 70, frostedGlass: true, frostedGlassBlur: 18 });
  expect(frosted.background).toBe(off.background);
  expect(frosted.contentBackground).toBe(off.contentBackground);
  expect(off.backdropFilter).toBeUndefined();
  expect(frosted.backdropFilter).toBe("blur(18px)");
});

test("uploads have one destination folder, shared by the tab and the docs", () => {
  expect(WALLPAPER_DIR).toBe("/Pictures/wallpapers");
});
