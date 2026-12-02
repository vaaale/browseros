"use client";

// THE modal shell (style guide § "Modal / dialog"): a full-screen scrim above
// every window and a centred panel, portalled to document.body. Windows are
// positioned with a CSS `transform` (Window.tsx), which makes them the
// containing block for any `position: fixed` descendant — an un-portalled
// overlay would resolve against the window's own bounds and render offset by
// wherever the window was dragged. Moved here from Build Studio's Dialogs.tsx
// (057) so every dialog shares one shell instead of each writing its own.

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

/** The style guide's modal panel. */
export const MODAL_PANEL = "w-[460px] max-w-[92vw] rounded-2xl border border-white/10 bg-[#15171e] p-6 text-sm shadow-2xl";

export function Overlay({
  children,
  onDismiss,
  labelledBy,
  panelClassName = MODAL_PANEL,
}: {
  children: React.ReactNode;
  /** A click on the scrim, outside the panel — or Escape (WAI-ARIA's dialog
   *  pattern; this drew role="dialog" and ignored the key, so a dialog closed
   *  from the keyboard only when an input inside it had focus). A dialog that
   *  must not close right now (a request in flight) passes a no-op. */
  onDismiss: () => void;
  /** The id of the element that names the dialog (its title). */
  labelledBy?: string;
  panelClassName?: string;
}) {
  // The latest onDismiss, read when the key arrives: callers pass a new
  // closure each render, and re-binding the listener for each is churn.
  const dismiss = useRef(onDismiss);
  const scrim = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dismiss.current = onDismiss;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the topmost dialog: portals append in mount order, so it is the
      // last overlay in the document.
      const open = document.querySelectorAll("[data-bos-overlay]");
      if (open[open.length - 1] === scrim.current) dismiss.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return createPortal(
    <div
      ref={scrim}
      data-bos-overlay=""
      className="fixed inset-0 z-[200000] flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby={labelledBy} className={panelClassName} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
