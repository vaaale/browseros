import type { OSSettings } from "./types";

/** VFS folder that uploaded wallpapers are written into (040 US1). Uploads go
 *  through the ordinary `POST /api/fs/upload` endpoint, so the files are plain
 *  user files: visible, movable and deletable in the Files app. */
export const WALLPAPER_DIR = "/Pictures/wallpapers";

/** The lowest alpha any chrome surface may reach, however far the UI
 *  transparency slider is pulled down (FR-008). Without it a user could make
 *  the chrome fully transparent and lose the text on it. */
export const CHROME_OPACITY_FLOOR = 0.45;

/** The blur radius the window chrome has always had (Tailwind's
 *  `backdrop-blur-md`), and therefore the DEFAULT value of `frostedGlassBlur`.
 *  Frosted glass defaults to ON at this radius, so an untouched install renders
 *  exactly the pre-040 chrome (FR-013/SC-005). It is only the default radius —
 *  never a fallback applied while the toggle is off (design.md rev 3). */
export const BASELINE_CHROME_BLUR = 12;

/** Largest frosted-glass radius the slider offers. */
export const MAX_CHROME_BLUR = 24;

// The two window-chrome surfaces at their pre-040 values — the anchor for
// FR-013/SC-005. `uiOpacity: 100` must reproduce these exactly.
//   container / title bar  bg-[#15171e]/95
//   content area           bg-[#0f1117]
const CONTAINER_RGB = "21, 23, 30";
const CONTAINER_ALPHA = 0.95;
const CONTENT_RGB = "15, 17, 23";
const CONTENT_ALPHA = 1;
// Window.tsx's title bar is `bg-white/5` painted OVER the container's
// background. Once the base colour is an inline style the class can no longer
// sit on top of it (an inline `background` beats a class), so the tint travels
// with the surface as its own layer and the composite is unchanged.
const TITLEBAR_TINT = "rgba(255, 255, 255, 0.05)";

/** The three settings that decide how the chrome is painted. */
export type ChromeSettings = Pick<OSSettings, "uiOpacity" | "frostedGlass" | "frostedGlassBlur">;

export interface ChromeStyle {
  /** Background for the chrome surface — the window's title bar, and the
   *  Appearance tab's preview card. Includes the title bar's tint layer. */
  background: string;
  /** Background for the window's content area (the app's backdrop). */
  contentBackground: string;
  /** `backdrop-filter` value for the window container, or undefined when there
   *  is to be no blur at all — Frosted glass switched off, or switched on at a
   *  radius of 0. */
  backdropFilter: string | undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Interpolate a surface from the readability floor (slider at 0) up to its own
 *  native alpha (slider at 100). For an opaque surface this is exactly the
 *  spec's `FLOOR + (1 - FLOOR) * t`; expressing it per-surface is what lets the
 *  already-slightly-translucent container land back on its own 0.95 at 100
 *  instead of being flattened to 1 (which would be a visible regression for
 *  every user who never touches the slider). */
function surfaceAlpha(nativeAlpha: number, uiOpacity: number): number {
  const t = clamp(Number.isFinite(uiOpacity) ? uiOpacity : 100, 0, 100) / 100;
  const alpha = CHROME_OPACITY_FLOOR + (nativeAlpha - CHROME_OPACITY_FLOOR) * t;
  // Trim float noise (0.7000000000000001) so the value is stable to compare.
  return Math.round(alpha * 1000) / 1000;
}

/** The single source of truth for how the window chrome is painted (ADR-2).
 *  `Window.tsx` and the Appearance tab's live preview both call this — neither
 *  re-derives the floor, the alpha mapping or the blur. */
export function chromeBackground(settings: ChromeSettings): ChromeStyle {
  const uiOpacity = settings.uiOpacity ?? 100;
  // A true on/off gate: off means NO backdrop blur, not a fallback radius.
  // Falling back to BASELINE_CHROME_BLUR made "off" and "on at the 12px
  // default" render identically, which is why the toggle appeared inert
  // (design.md rev 3). Absent (pre-040 settings) is the default, i.e. on.
  const frostedGlass = settings.frostedGlass ?? true;
  const radius = frostedGlass
    ? clamp(Number.isFinite(settings.frostedGlassBlur) ? settings.frostedGlassBlur : BASELINE_CHROME_BLUR, 0, MAX_CHROME_BLUR)
    : 0;

  return {
    background: `linear-gradient(${TITLEBAR_TINT}, ${TITLEBAR_TINT}), rgba(${CONTAINER_RGB}, ${surfaceAlpha(CONTAINER_ALPHA, uiOpacity)})`,
    contentBackground: `rgba(${CONTENT_RGB}, ${surfaceAlpha(CONTENT_ALPHA, uiOpacity)})`,
    backdropFilter: radius > 0 ? `blur(${radius}px)` : undefined,
  };
}
