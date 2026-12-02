// While a pointer drag is held — a pane's ResizeHandle, a window's move or
// resize — no iframe takes pointer events.
//
// Pointer capture alone does not keep a drag alive across an iframe in current
// Chrome: a sandboxed iframe without allow-same-origin (a Build Studio mockup,
// an app) runs out of process, and capture does not pull that frame's pointer
// events back to the page. Measured: after `gotpointercapture`, not one
// pointermove — nor the pointerup — reached the page while the pointer was over
// the iframe, so the drag froze and its session never ended. With the root
// marked, `.bos-pointer-drag iframe { pointer-events: none }` (globals.css)
// sends those moves to the page, where the drag listens. Capture stays: it
// still covers everything that is not an iframe.
//
// DOM-free apart from its default argument, so the counting is unit-testable
// (tests/apps/pointer-drag-guard.test.ts).

export const POINTER_DRAG_CLASS = "bos-pointer-drag";

type Root = { classList: Pick<DOMTokenList, "add" | "remove"> };

const held = new WeakMap<Root, number>();

/** Mark `root` for the length of one drag. Returns the release, which runs
 *  once however often it is called; the mark goes when the last drag held on
 *  the root is released. */
export function holdPointerDrag(root: Root = document.documentElement): () => void {
  held.set(root, (held.get(root) ?? 0) + 1);
  root.classList.add(POINTER_DRAG_CLASS);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (held.get(root) ?? 1) - 1;
    held.set(root, left);
    if (left === 0) root.classList.remove(POINTER_DRAG_CLASS);
  };
}
