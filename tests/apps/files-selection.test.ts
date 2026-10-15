// 008-files-multiselect-dragdrop — the pure selection model (src/apps/files/selection.ts).
//
// These are contract tests for the US1 gestures: plain-click-clears (FR-004),
// shift-range (FR-002), ctrl/cmd toggle (FR-014), select-all (FR-005), marquee
// intersection (FR-003), prune-on-refresh (FR-011), and the collision-safe
// name helper (FR-010 client preview). They drive the functions the app calls,
// not a re-implementation.
//   npm run test:unit -- tests/apps/files-selection.test.ts
import { test, expect } from "@playwright/test";
import {
  emptySelection,
  plainClick,
  shiftRange,
  toggle,
  selectAll,
  marqueeSelect,
  prune,
  parentOf,
  baseName,
  uniqueSiblingName,
  type Selection,
  type Rect,
} from "../../src/apps/files/selection";

const A = "/Documents/a";
const B = "/Documents/b";
const C = "/Documents/c";
const D = "/Documents/d";
const ORDER = [A, B, C, D];

test("plain click selects only the clicked item and re-anchors (FR-004)", () => {
  const prev: Selection = { paths: new Set([A, B, C]), anchor: A };
  const next = plainClick(prev, D);
  expect([...next.paths]).toEqual([D]);
  expect(next.anchor).toBe(D);
});

test("shift-click selects the contiguous run from anchor to click, inclusive (FR-002)", () => {
  // Anchor on A (via a plain click), shift-click D -> A,B,C,D.
  const anchored = plainClick(emptySelection(), A);
  expect(shiftRange(anchored, ORDER, D).paths).toEqual(new Set([A, B, C, D]));

  // The range is symmetric: shift-clicking ABOVE the anchor selects upward.
  const shifted = shiftRange(anchored, ORDER, B);
  expect([...shifted.paths]).toEqual([A, B]);
});

test("shift-click keeps measuring from the original anchor until re-anchored (FR-002)", () => {
  const anchored = plainClick(emptySelection(), A);
  // First shift-click to D; the anchor is still A.
  const first = shiftRange(anchored, ORDER, D);
  expect(first.anchor).toBe(A);
  // A second shift-click measures from A again (not from D).
  const second = shiftRange(first, ORDER, C);
  expect([...second.paths].sort()).toEqual([A, B, C]);
});

test("shift-click with no anchor degrades to a single select", () => {
  const next = shiftRange(emptySelection(), ORDER, B);
  expect([...next.paths]).toEqual([B]);
});

test("ctrl/cmd toggle adds an unselected item and removes a selected one, leaving the rest (FR-014)", () => {
  const base: Selection = { paths: new Set([A, C]), anchor: A };
  const added = toggle(base, B);
  expect([...added.paths].sort()).toEqual([A, B, C]);
  const removed = toggle(added, C);
  expect([...removed.paths].sort()).toEqual([A, B]);
  expect(removed.anchor).toBe(C);
});

test("select-all selects every item in the folder and anchors the first (FR-005)", () => {
  const next = selectAll(ORDER);
  expect(next.paths).toEqual(new Set(ORDER));
  expect(next.anchor).toBe(A);
});

test("select-all on an empty folder is empty", () => {
  const next = selectAll([]);
  expect(next.paths.size).toBe(0);
  expect(next.anchor).toBeNull();
});

const rect = (top: number, bottom: number): Rect => ({ top, bottom, left: 0, right: 100 });
const box = (top: number, bottom: number, left: number, right: number): Rect => ({ top, bottom, left, right });

test("marquee selects exactly the rows it intersects on BOTH axes (FR-003)", () => {
  // Four 30px-tall rows stacked: a, b, c, d.
  const rowRects: Rect[] = [rect(0, 30), rect(30, 60), rect(60, 90), rect(90, 120)];
  // A marquee spanning rows b..c (y 35..85) and overlapping them horizontally.
  const res = marqueeSelect({ order: ORDER, rowRects, rect: rect(35, 85), prev: emptySelection(), additive: false });
  expect([...res.paths].sort()).toEqual([B, C]);
});

// Rows are width-capped and left-aligned (FR-017, Q3=B) so an empty band always
// exists to their RIGHT for a marquee to start in. A rectangle drawn entirely
// inside that band crosses the rows vertically but must select NOTHING — the
// horizontal axis is what makes it a no-op. With the vertical-only hit test the
// as-shipped code used ("rows are full-width, so horizontal always overlaps"),
// merely pressing and dragging straight down the empty band selected every row
// it passed.
//
//   npm run test:unit -- tests/apps/files-selection.test.ts
test("a marquee entirely right of the width-capped rows selects nothing (FR-003/FR-017)", () => {
  // Rows capped at x 0..260; the empty band starts at 260.
  const rowRects: Rect[] = [box(0, 30, 0, 260), box(30, 60, 0, 260), box(60, 90, 0, 260), box(90, 120, 0, 260)];
  // Crosses rows b and c vertically, but lies wholly in the band (x 300..380).
  const miss = marqueeSelect({
    order: ORDER,
    rowRects,
    rect: box(35, 85, 300, 380),
    prev: emptySelection(),
    additive: false,
  });
  expect([...miss.paths]).toEqual([]);

  // Dragged back leftwards from the band so it now overlaps the rows' extent,
  // the same vertical span selects b and c.
  const hit = marqueeSelect({
    order: ORDER,
    rowRects,
    rect: box(35, 85, 200, 380),
    prev: emptySelection(),
    additive: false,
  });
  expect([...hit.paths].sort()).toEqual([B, C]);
});

test("a marquee entirely LEFT of a row's box does not select it (FR-003)", () => {
  // A single row indented to x 40..260; a marquee in x 0..30 misses it.
  const rowRects: Rect[] = [box(0, 30, 40, 260)];
  const res = marqueeSelect({ order: [A], rowRects, rect: box(0, 30, 0, 30), prev: emptySelection(), additive: false });
  expect(res.paths.size).toBe(0);
});

test("marquee replaces by default and unions when additive", () => {
  const rowRects: Rect[] = [rect(0, 30), rect(30, 60), rect(60, 90), rect(90, 120)];
  const prev: Selection = { paths: new Set([D]), anchor: D };
  const replaced = marqueeSelect({ order: ORDER, rowRects, rect: rect(0, 20), prev, additive: false });
  expect([...replaced.paths]).toEqual([A]);
  const additive = marqueeSelect({ order: ORDER, rowRects, rect: rect(0, 20), prev, additive: true });
  expect([...additive.paths].sort()).toEqual([A, D]);
});

test("marquee over an empty intersection is a clean no-op (edge: empty folder)", () => {
  const rowRects: Rect[] = [rect(0, 30)];
  // Marquee far below the only row.
  const res = marqueeSelect({ order: [A], rowRects, rect: rect(100, 200), prev: emptySelection(), additive: false });
  expect(res.paths.size).toBe(0);
});

test("prune drops vanished paths and keeps a still-valid anchor (FR-011)", () => {
  const prev: Selection = { paths: new Set([A, B, C]), anchor: A };
  const next = prune(prev, new Set([A, C]));
  expect([...next.paths].sort()).toEqual([A, C]);
  expect(next.anchor).toBe(A);
  // If the anchor vanished, it is cleared.
  const orphan = prune({ paths: new Set([B, C]), anchor: B }, new Set([C]));
  expect([...orphan.paths]).toEqual([C]);
  expect(orphan.anchor).toBeNull();
});

test("uniqueSiblingName leaves a free name and suffixes a taken one (FR-010)", () => {
  expect(uniqueSiblingName("report.pdf", new Set(["other.txt"]))).toBe("report.pdf");
  expect(uniqueSiblingName("report.pdf", new Set(["report.pdf"]))).toBe("report (1).pdf");
  expect(uniqueSiblingName("report.pdf", new Set(["report.pdf", "report (1).pdf"]))).toBe("report (2).pdf");
  // No extension.
  expect(uniqueSiblingName("archive", new Set(["archive", "archive (1)"]))).toBe("archive (2)");
  // Accepts an array too.
  expect(uniqueSiblingName("x.txt", ["x.txt"])).toBe("x (1).txt");
});

test("parentOf and baseName resolve VFS paths", () => {
  expect(parentOf("/")).toBe("/");
  expect(parentOf("/Documents")).toBe("/");
  expect(parentOf("/Documents/a/b.txt")).toBe("/Documents/a");
  expect(baseName("/Documents/a/b.txt")).toBe("b.txt");
  expect(baseName("/")).toBe("");
});
