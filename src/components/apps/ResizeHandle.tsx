"use client";

import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { DragSession } from "./resize-handle-session";
import { holdPointerDrag } from "./pointer-drag-guard";

// A draggable divider for resizing a sibling — a panel's width (`axis` "x",
// the default) or a box's height (`axis` "y": the Assistant's message box). The
// consumer owns the size (getSize/setSize); the handle clamps to [min, max]. Set
// `invert` for a handle on the LEFT edge of the panel it sizes (e.g. a right-hand
// panel), where dragging left should grow the panel — or on the TOP edge of a
// box below it, where dragging up should. Listeners live on `window` so the
// drag keeps tracking even when the pointer crosses other elements; iframes
// take no pointer events while it lasts (pointer-drag-guard.ts). `className`
// and `children` replace the default thin bar's look; `label` names it.
//
// Drag-session contract (mirrors the desktop window's own drag/resize in
// Window.tsx — see its startDrag/startResize for the reference pattern; the
// pointer-id-scoped, end-exactly-once state machine itself lives in the pure,
// unit-tested resize-handle-session.ts): the initiating pointer is captured
// on pointerdown, so pointermove/pointerup keep being delivered here even
// while the pointer is over an embedded iframe elsewhere in the window; the
// session ends on EITHER pointerup or pointercancel, exactly once, with
// identical cleanup (drag state cleared, window listeners removed, body
// userSelect restored); pointer events from any pointerId other than the one
// that started the session are ignored; and the size is applied at most
// once per animation frame — the last one still pending when the session ends
// is applied then, not dropped. Once a session has ended, no residual state can
// let a later pointermove — including one that hovers back over the handle —
// resume resizing.
export function ResizeHandle({
  getSize,
  setSize,
  min = 120,
  max = 800,
  invert = false,
  axis = "x",
  label,
  className = "w-1 shrink-0 cursor-col-resize bg-white/5 transition-colors hover:bg-sky-400/40",
  children,
}: {
  getSize: () => number;
  setSize: (size: number) => void;
  min?: number;
  max?: number;
  invert?: boolean;
  axis?: "x" | "y";
  label?: string;
  className?: string;
  children?: ReactNode;
}) {
  const drag = useRef<{ session: DragSession; nextSize: number; rafId: number | null } | null>(null);
  // Holds the exact end-handler reference passed to addEventListener, so the
  // handler can remove its own sibling listener (pointerup vs. pointercancel,
  // whichever didn't fire) via a ref read instead of referencing its own
  // `const` name — self-reference from within a useCallback body is flagged
  // by the React Compiler lint rule as an unsafe stale-closure pattern.
  const endRef = useRef<() => void>(() => {});
  // The pointer-drag guard's release while a session is held: capture alone
  // does not reach into an out-of-process (sandboxed) iframe in current
  // Chrome, so iframes take no pointer events during the drag.
  const releaseGuard = useRef<(() => void) | null>(null);

  const applyFrame = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    d.rafId = null;
    setSize(d.nextSize);
  }, [setSize]);

  const onMove = useCallback(
    (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const size = d.session.sizeFor(e.pointerId, axis === "x" ? e.clientX : e.clientY, min, max, invert);
      if (size === null) return;
      d.nextSize = size;
      if (d.rafId === null) d.rafId = requestAnimationFrame(applyFrame);
    },
    [applyFrame, axis, invert, min, max],
  );

  const onEnd = useCallback(() => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", endRef.current);
    window.removeEventListener("pointercancel", endRef.current);
    releaseGuard.current?.();
    releaseGuard.current = null;
    const d = drag.current;
    if (!d || !d.session.end()) return; // already ended — cleanup already ran
    // The size the pointer reached, applied now rather than dropped with its
    // frame: a release in the same frame as the last move would lose it.
    if (d.rafId !== null) {
      cancelAnimationFrame(d.rafId);
      setSize(d.nextSize);
    }
    drag.current = null;
    document.body.style.userSelect = "";
  }, [onMove, setSize]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      const startSize = getSize();
      drag.current = { session: new DragSession(e.pointerId, axis === "x" ? e.clientX : e.clientY, startSize), nextSize: startSize, rafId: null };
      endRef.current = onEnd;
      document.body.style.userSelect = "none";
      // See Window.tsx's startDrag/startResize for the same pattern and
      // rationale: without capture, fast pointer movement over an embedded
      // iframe silently drops move/up events, leaving drag state stuck and
      // the drag "resuming" on the next stray pointermove that reaches window.
      e.currentTarget.setPointerCapture(e.pointerId);
      releaseGuard.current = holdPointerDrag();
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd, { once: true });
      window.addEventListener("pointercancel", onEnd, { once: true });
    },
    [axis, getSize, onEnd, onMove],
  );

  useEffect(() => {
    return () => {
      releaseGuard.current?.();
      const d = drag.current;
      if (d?.rafId != null) cancelAnimationFrame(d.rafId);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, [onEnd, onMove]);

  return (
    <div
      onPointerDown={onPointerDown}
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      title={label}
      className={className}
    >
      {children}
    </div>
  );
}
