// UI defect: every `h-5 w-9` toggle in BOS painted its knob hanging off the
// right edge of the track. The class strings looked right —
//
//     <button className="relative h-5 w-9 rounded-full">        // 36px track
//       <span className={`absolute top-0.5 h-4 w-4 ${on ? "translate-x-4" : "translate-x-0.5"}`} />
//
// — but the knob declared no horizontal origin, so it fell back to its STATIC
// position inside a <button>, which Chrome centres (UA `text-align: center`).
// Measured in Chromium, the 36x20 track rendered:
//
//     on : knob.x - track.x = 34px, right gap = -14px   (14px PAST the edge)
//     off: knob.x - track.x = 20px, right gap =   0px   ("off" flush right)
//
// No class-name assertion can catch that — the bug only exists once a layout
// engine resolves the static position. The fix gives the knob an explicit
// `left` and derives the travel arithmetically here, in ONE place, for the one
// shared <Switch>/<SwitchTrack> every toggle now renders.
//
// This file pins the arithmetic; the real pixels are pinned by the bounding-box
// leg of e2e/040-appearance.spec.ts.
//
//   npm run test:unit -- tests/components/switch-geometry.test.ts

import { test, expect } from "@playwright/test";
import { SWITCH_SIZES, switchGeometry, type SwitchSize } from "../../src/components/ui/switch-geometry";

const SIZES = Object.keys(SWITCH_SIZES) as SwitchSize[];

test("every size exposes a positive track, knob and inset", () => {
  expect(SIZES.length).toBeGreaterThan(0);
  for (const size of SIZES) {
    const g = switchGeometry(size);
    expect(g.knob, size).toBeGreaterThan(0);
    expect(g.inset, size).toBeGreaterThan(0);
    expect(g.trackW, size).toBeGreaterThan(g.knob);
    expect(g.trackH, size).toBeGreaterThan(g.knob);
  }
});

test("the knob is symmetric in BOTH states — this is the defect", () => {
  for (const size of SIZES) {
    const { trackW, knob, inset, travel } = switchGeometry(size);

    // off: knob sits at `inset`, so the gap on its left is `inset`...
    const offLeftGap = inset;
    const offRightGap = trackW - (inset + knob);
    // on: knob has travelled, so the gap on its right must be the SAME inset.
    const onLeftGap = inset + travel;
    const onRightGap = trackW - (inset + travel + knob);

    expect(offLeftGap, `${size} off-state left gap`).toBe(inset);
    expect(onRightGap, `${size} on-state right gap`).toBe(inset);
    // ...and the two states are mirror images of each other.
    expect(onLeftGap, `${size} is not mirror-symmetric`).toBe(offRightGap);
    // The knob never escapes the track — the bug rendered onRightGap = -14.
    expect(onRightGap, `${size} knob overhangs the track`).toBeGreaterThan(0);
  }
});

test("the knob is vertically centred, so the inset reads the same on all four edges", () => {
  for (const size of SIZES) {
    const { trackH, knob, inset } = switchGeometry(size);
    expect(trackH - knob - inset, `${size} vertical`).toBe(inset);
  }
});

test("travel is derived from the track, never hand-written per call site", () => {
  for (const size of SIZES) {
    const { trackW, knob, inset, travel } = switchGeometry(size);
    expect(travel, size).toBe(trackW - knob - inset * 2);
  }
});
