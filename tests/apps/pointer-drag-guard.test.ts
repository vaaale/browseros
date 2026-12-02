// While a pointer drag is held, iframes take no pointer events (033's bug, back
// in current Chrome; found triaging the e2e suite for 058).
//
//   npm run test:unit -- tests/apps/pointer-drag-guard.test.ts
//
// ResizeHandle and Window.tsx kept a drag alive across an iframe with pointer
// capture alone. Chrome now runs a sandboxed iframe without allow-same-origin
// (a Build Studio mockup, an app) out of process, and capture does not pull
// that frame's pointer events back: measured on the e2e rig, after
// `gotpointercapture` not one pointermove — nor the pointerup — reached the
// page while the pointer was over the iframe. The drag froze, and the session
// never ended. The guard marks the root while any drag is held, and CSS turns
// pointer events off for every iframe under that mark, so the moves land on
// the page where the drag listens. The browser half is e2e/033-fix-pane-resize.

import { test, expect } from "@playwright/test";
import { holdPointerDrag, POINTER_DRAG_CLASS } from "../../src/components/apps/pointer-drag-guard";

function fakeRoot() {
  const classes = new Set<string>();
  return { classes, classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) } };
}

test("the root is marked while a drag is held, and unmarked when it ends", () => {
  const root = fakeRoot();
  const release = holdPointerDrag(root);
  expect(root.classes.has(POINTER_DRAG_CLASS)).toBe(true);
  release();
  expect(root.classes.has(POINTER_DRAG_CLASS)).toBe(false);
});

test("two drags at once (a pane and a window): the mark stays until the last one ends", () => {
  const root = fakeRoot();
  const first = holdPointerDrag(root);
  const second = holdPointerDrag(root);
  first();
  expect(root.classes.has(POINTER_DRAG_CLASS)).toBe(true);
  second();
  expect(root.classes.has(POINTER_DRAG_CLASS)).toBe(false);
});

test("a release that fires twice (pointerup AND pointercancel) counts once", () => {
  const root = fakeRoot();
  const first = holdPointerDrag(root);
  const second = holdPointerDrag(root);
  first();
  first();
  expect(root.classes.has(POINTER_DRAG_CLASS), "the second drag is still held").toBe(true);
  second();
  expect(root.classes.has(POINTER_DRAG_CLASS)).toBe(false);
});
