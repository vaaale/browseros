/**
 * Pixel geometry for the OS switch (`./Switch.tsx`). Framework-free on purpose
 * (§1.3 interface segregation) so the arithmetic is unit-testable without React
 * — see `tests/components/switch-geometry.test.ts`.
 *
 * WHY NUMBERS AND NOT TAILWIND CLASSES. Tailwind's JIT can only emit classes it
 * can see as literal strings, so a size-parameterised component cannot build
 * `translate-x-[18px]` at runtime; a lookup table of literal class strings would
 * scatter the geometry back across as many entries as there are sizes. Keeping
 * the four numbers here and applying them as inline styles is what makes
 * "the geometry lives in exactly one place" literally true. Colour, radius and
 * transitions stay Tailwind utilities, per the style guide.
 *
 * THE DEFECT THIS EXISTS TO PREVENT. Every call site used to write the knob as
 * `absolute top-0.5 ... translate-x-4` with no `left`, so the knob started from
 * its STATIC position — which inside a `<button>` Chrome centres — and the
 * hand-picked translate was measured from an origin 18px to the right of the
 * one the author assumed. `inset` below is applied as a real `left`, so the
 * origin is the track's left edge and `travel` is exact.
 */

export type SwitchSize = "sm" | "md";

/** Track width x height, and knob diameter, in CSS pixels. */
export const SWITCH_SIZES: Record<SwitchSize, { trackW: number; trackH: number; knob: number }> = {
  /** Dense rows: app toolbars, per-row settings. */
  sm: { trackW: 28, trackH: 16, knob: 12 },
  /** Default: Settings panes and anything with a full-width label beside it. */
  md: { trackW: 36, trackH: 20, knob: 16 },
};

export interface SwitchGeometry {
  trackW: number;
  trackH: number;
  knob: number;
  /** Gap between the knob and the track on every edge it is resting against. */
  inset: number;
  /** Horizontal distance the knob moves from off to on. */
  travel: number;
}

export function switchGeometry(size: SwitchSize): SwitchGeometry {
  const { trackW, trackH, knob } = SWITCH_SIZES[size];
  // One inset governs all four edges: derive it from the vertical fit, which is
  // the axis with no state to it, then reuse it horizontally. That is what makes
  // the knob read as symmetric in both states.
  const inset = (trackH - knob) / 2;
  return { trackW, trackH, knob, inset, travel: trackW - knob - inset * 2 };
}
