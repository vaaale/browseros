"use client";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppIcon } from "@/components/desktop/icons";

// The pieces of a right-click menu that offers Open and Open with (086) — the Files
// app's menu and the Event Viewer's are built from these, so the two read the same:
// the same container, the same rows, the same "default" badge. App-neutral on
// purpose (it knows nothing of files or events), which is why it is not in
// src/components/ui/ (style guide §1 keeps that to one component).

const MENU_MARGIN = 4;

/** The menu's container: a `document.body` portal (every app window is CSS-transform
 *  positioned, which makes a `fixed` child offset — design-heuristics) clamped to the
 *  viewport. `contentKey` is bumped when the content changes size (an async lookup
 *  lands after first paint), so the clamp re-measures. */
export function MenuShell({ x, y, testid, contentKey, children }: { x: number; y: number; testid: string; contentKey?: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x, y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - width - MENU_MARGIN)),
      y: Math.max(MENU_MARGIN, Math.min(y, window.innerHeight - height - MENU_MARGIN)),
    });
  }, [x, y, contentKey]);
  return createPortal(
    <div
      ref={ref}
      style={{ position: "fixed", left: pos.x, top: pos.y, zIndex: 100002 }}
      className="min-w-[180px] rounded border border-white/15 bg-neutral-900 py-1 text-xs shadow-2xl"
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-testid={testid}
    >
      {children}
    </div>,
    document.body,
  );
}

export function MenuHeader({ children }: { children: ReactNode }) {
  return <div className="px-3 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/40">{children}</div>;
}

export function MenuDivider() {
  return <div className="mx-2 my-1 h-px bg-white/10" />;
}

export function MenuSection({ children }: { children: ReactNode }) {
  return <div className="px-3 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-white/40">{children}</div>;
}

/** A plain row: icon, label, and — for Open — the app it will use. */
export function MenuItem({
  icon,
  label,
  hint,
  disabled,
  testid,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  /** What the item will use (Open names the app). A separate element, so `label` stays the button's own text. */
  hint?: string;
  disabled?: boolean;
  testid: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-white/80 hover:bg-white/10 disabled:opacity-35 disabled:hover:bg-transparent"
      data-testid={testid}
    >
      <span className="shrink-0 text-white/60">{icon}</span>
      <span className="flex-1">{label}</span>
      {hint ? (
        <span className="shrink-0 text-[11px] text-white/40" data-testid={`${testid}-app`}>
          {hint}
        </span>
      ) : null}
    </button>
  );
}

/** An "Open with …" row: the TARGET app's own manifest icon (a hidden app like
 *  html-viewer has no dock icon and still shows its glyph), and a "default" badge on
 *  the one Open would use. */
export function AppRow({
  icon,
  label,
  isDefault,
  testid,
  appId,
  defaultTestid,
  onClick,
}: {
  icon: string;
  label: string;
  isDefault?: boolean;
  testid: string;
  appId?: string;
  defaultTestid: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-white/80 hover:bg-white/10"
      data-testid={testid}
      data-app={appId}
    >
      <AppIcon name={icon} size={14} className="shrink-0" />
      <span className="flex-1">{label}</span>
      {isDefault ? <DefaultBadge testid={defaultTestid} /> : null}
    </button>
  );
}

export function DefaultBadge({ testid }: { testid: string }) {
  return (
    <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-[10px] text-white/90" data-testid={testid}>
      default
    </span>
  );
}
