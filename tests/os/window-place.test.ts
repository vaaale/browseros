// Where a window an app opens of itself goes (069 FR-011, Q-2 (a), Q-4;
// design ADR-4; tasks T007).
//
//   npm run test:unit -- tests/os/window-place.test.ts
//
// Before 069 every new window opened centred and cascaded (`launch`), which
// covers the middle of the window that asked — for Role Play, its chat. The
// user's answer to Q-2: beside the opener where the desktop has room for both,
// else BOS's cascade, at the suggested size, clamped to the desktop.

import { test, expect } from "@playwright/test";
import { DESKTOP_INSET, MIN_WINDOW, placeKeyed } from "../../src/os/window-place";
import type { WindowInstance } from "../../src/os/types";

const VIEWPORT = { width: 1920, height: 1080 };
const CASCADE = { x: 500, y: 300 };
const cascade = () => CASCADE;
const DEFAULTS = { width: 1536, height: 838 };

function opener(bounds: Partial<WindowInstance>): WindowInstance {
  return { id: "o", appId: "app", title: "App", x: 20, y: 60, width: 940, height: 840, zIndex: 2, minimized: false, maximized: false, ...bounds };
}

test("beside the opener, on its right, tops aligned, 12 px apart (Q-2 (a), Q-4)", () => {
  expect(placeKeyed({ size: { width: 640, height: 470 }, defaults: DEFAULTS, opener: opener({}), viewport: VIEWPORT, cascade })).toEqual({ x: 972, y: 60, width: 640, height: 470 });
});

test("on its left when the right has no room", () => {
  const o = opener({ x: 900, width: 900 });
  expect(placeKeyed({ size: { width: 640, height: 470 }, defaults: DEFAULTS, opener: o, viewport: VIEWPORT, cascade })).toEqual({ x: 900 - 12 - 640, y: 60, width: 640, height: 470 });
});

test("BOS's cascade when neither side has room, or the opener is maximised, minimised or gone", () => {
  const size = { width: 640, height: 470 };
  const wide = opener({ x: 300, width: 1300 });
  expect(placeKeyed({ size, defaults: DEFAULTS, opener: wide, viewport: VIEWPORT, cascade })).toEqual({ ...CASCADE, ...size });
  expect(placeKeyed({ size, defaults: DEFAULTS, opener: opener({ maximized: true }), viewport: VIEWPORT, cascade })).toEqual({ ...CASCADE, ...size });
  expect(placeKeyed({ size, defaults: DEFAULTS, opener: opener({ minimized: true }), viewport: VIEWPORT, cascade })).toEqual({ ...CASCADE, ...size });
  expect(placeKeyed({ size, defaults: DEFAULTS, viewport: VIEWPORT, cascade })).toEqual({ ...CASCADE, ...size });
});

test("a window taller than the room below the opener's top moves up to stay on the desktop", () => {
  const o = opener({ y: 700, height: 300, width: 600 });
  const placed = placeKeyed({ size: { width: 640, height: 600 }, defaults: DEFAULTS, opener: o, viewport: VIEWPORT, cascade });
  expect(placed.y + placed.height).toBe(VIEWPORT.height - DESKTOP_INSET.bottom);
  expect(placed.x).toBe(20 + 600 + 12);
});

test("without a size, the app's default size; a size is clamped to the desktop and floored at the window minimum (FR-011)", () => {
  expect(placeKeyed({ defaults: DEFAULTS, viewport: VIEWPORT, cascade })).toMatchObject({ width: DEFAULTS.width, height: DEFAULTS.height });
  const huge = placeKeyed({ size: { width: 5000, height: 4000 }, defaults: DEFAULTS, viewport: VIEWPORT, cascade });
  expect(huge.width).toBe(VIEWPORT.width - DESKTOP_INSET.left - DESKTOP_INSET.right);
  expect(huge.height).toBe(VIEWPORT.height - DESKTOP_INSET.top - DESKTOP_INSET.bottom);
  expect(placeKeyed({ size: { width: 10, height: 10 }, defaults: DEFAULTS, viewport: VIEWPORT, cascade })).toMatchObject(MIN_WINDOW);
  // A desktop smaller than the minimum: the minimum wins.
  expect(placeKeyed({ size: { width: 640, height: 470 }, defaults: DEFAULTS, viewport: { width: 200, height: 150 }, cascade })).toMatchObject(MIN_WINDOW);
});

test("BOS's cascade is kept on the desktop too — never under the Dock (Workflows US24 e2e: a surface's Send opened behind the Dock)", () => {
  // A 1280×720 desktop, the opener too wide for anything beside it, and the
  // cascade proposing a spot whose bottom runs past the Dock's inset.
  const vp = { width: 1280, height: 720 };
  const wide = opener({ x: 129, y: 20, width: 1022, height: 700 });
  const low = () => ({ x: 289, y: 92 });
  const placed = placeKeyed({ defaults: { width: 760, height: 640 }, opener: wide, viewport: vp, cascade: low });
  expect(placed.y + placed.height).toBeLessThanOrEqual(vp.height - DESKTOP_INSET.bottom);
  expect(placed.y).toBeGreaterThanOrEqual(DESKTOP_INSET.top);
  expect(placed.x).toBe(289);
  // And off the right edge: pulled back in.
  const farRight = placeKeyed({ defaults: { width: 760, height: 400 }, viewport: vp, cascade: () => ({ x: 900, y: 100 }) });
  expect(farRight.x + farRight.width).toBeLessThanOrEqual(vp.width - DESKTOP_INSET.right);
  expect(farRight.y).toBe(100);
});
