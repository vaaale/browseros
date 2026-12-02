// Where a window an app opens of itself goes (069 FR-011, Q-2; design ADR-4).
// Pure and framework-free: the OS store calls it with the viewport.

import type { WindowBounds, WindowInstance } from "./types";

export const TOPBAR_H = 32;

/** The frame a maximised window fills (Window.tsx): the desktop a window may use. */
export const DESKTOP_INSET = { top: TOPBAR_H + 8, left: 8, right: 8, bottom: 84 } as const;

/** The smallest window a person can drag one down to (os-store's resize floor). */
export const MIN_WINDOW = { width: 280, height: 180 } as const;

/** The gap between a window and the opener it opens beside (mockup-viewer.html D6). */
export const BESIDE_GAP = 12;

export interface KeyedPlacementInput {
  /** The size the app suggested, if any. */
  size?: { width: number; height: number };
  /** The app's default size (the store's 80 % rule). */
  defaults: { width: number; height: number };
  /** The window that asked. */
  opener?: WindowInstance;
  viewport: { width: number; height: number };
  /** BOS's usual place for a window of this size. */
  cascade: (width: number, height: number) => { x: number; y: number };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));

/** A new keyed window's bounds: the suggested size (else the app's default),
 *  clamped to the desktop and floored at the window minimum; placed beside
 *  the opener — its right, else its left, tops aligned (Q-4) — where the
 *  desktop has room for both, else BOS's cascade (Q-2 (a)) — kept on the
 *  desktop, clear of the Dock. */
export function placeKeyed(o: KeyedPlacementInput): WindowBounds {
  const { viewport: vp } = o;
  const left = DESKTOP_INSET.left;
  const right = vp.width - DESKTOP_INSET.right;
  const top = DESKTOP_INSET.top;
  const bottom = vp.height - DESKTOP_INSET.bottom;
  const wanted = o.size ?? o.defaults;
  const width = Math.max(MIN_WINDOW.width, Math.min(wanted.width, right - left));
  const height = Math.max(MIN_WINDOW.height, Math.min(wanted.height, bottom - top));

  const opener = o.opener;
  if (opener && !opener.maximized && !opener.minimized) {
    const y = clamp(opener.y, top, Math.max(top, bottom - height));
    const onRight = opener.x + opener.width + BESIDE_GAP;
    if (onRight + width <= right) return { x: onRight, y, width, height };
    const onLeft = opener.x - BESIDE_GAP - width;
    if (onLeft >= left) return { x: onLeft, y, width, height };
  }
  // The cascade knows nothing of the Dock or the desktop's edges: keep its
  // spot on the desktop, or the window's bottom opens under the Dock.
  const spot = o.cascade(width, height);
  return {
    x: clamp(spot.x, left, Math.max(left, right - width)),
    y: clamp(spot.y, top, Math.max(top, bottom - height)),
    width,
    height,
  };
}
