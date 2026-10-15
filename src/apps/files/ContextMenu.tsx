"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Pencil, Copy, Move, Download, Trash2, Check } from "lucide-react";
import type { ReactNode } from "react";
import type { VfsEntry } from "@/os/types";
import type { Selection } from "./selection";
import type { FileHandlerView } from "@/os/file-handlers";
import { AppIcon } from "@/components/desktop/icons";

// The full right-click menu (008, design D3, Q2=A). Generalizes the old
// Download-only CursorMenu: it acts on the WHOLE selection, enables batch
// actions (Copy / Move / Download / Delete) for any non-empty selection and
// greys the single-only ones (Open / Rename) for >1. The one-item case is a
// length-1 selection, so every pre-existing action behaves exactly as before
// (FR-013 / SC-005). The document.body portal + viewport clamp and the
// `files-context-menu` testid are preserved verbatim (R3).

const MENU_MARGIN = 4;

// Note: no keyboard-shortcut hints are rendered as button text — the existing
// `files-context-menu-download` contract (036/037) asserts its text is exactly
// "Download" / "Download as zip", so the label must be the button's full text.
function Item({
  icon,
  label,
  disabled,
  testid,
  onClick,
}: {
  icon: ReactNode;
  label: string;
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
    </button>
  );
}

interface ContextMenuProps {
  x: number;
  y: number;
  selection: Selection;
  /** The sole selected entry (null when 0 or >1) — drives single-only actions. */
  singleEntry: VfsEntry | null;
  handlers: FileHandlerView[];
  /** Bumped when the menu's contents change size (the async handler lookup
   *  lands after first paint, so the clamp below has to re-measure). */
  contentKey: number;
  onOpen: (entry: VfsEntry) => void;
  onRename: (entry: VfsEntry) => void;
  onCopy: () => void;
  onMove: () => void;
  onDownload: () => void;
  onDelete: () => void;
  onPickHandler: (handler: FileHandlerView, entry: VfsEntry) => void;
}

export function ContextMenu({
  x,
  y,
  selection,
  singleEntry,
  handlers,
  contentKey,
  onOpen,
  onRename,
  onCopy,
  onMove,
  onDownload,
  onDelete,
  onPickHandler,
}: ContextMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x, y });
  const size = selection.paths.size;
  const multi = size > 1;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - width - MENU_MARGIN)),
      y: Math.max(MENU_MARGIN, Math.min(y, window.innerHeight - height - MENU_MARGIN)),
    });
  }, [x, y, contentKey]);

  const header = size === 0 ? "Nothing selected" : size === 1 ? "1 item" : `${size} items selected`;
  const downloadLabel = size === 1 && singleEntry?.type === "dir" ? "Download as zip" : "Download";

  return createPortal(
    <div
      ref={ref}
      style={{ position: "fixed", left: pos.x, top: pos.y, zIndex: 100002 }}
      className="min-w-[180px] rounded border border-white/15 bg-neutral-900 py-1 text-xs shadow-2xl"
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="files-context-menu"
    >
      <div className="px-3 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/40">{header}</div>
      <Item
        icon={<ExternalLink size={14} />}
        label="Open"
        testid="files-context-menu-open"
        disabled={multi}
        onClick={() => singleEntry && onOpen(singleEntry)}
      />
      <Item
        icon={<Pencil size={14} />}
        label="Rename…"
        testid="files-context-menu-rename"
        disabled={multi}
        onClick={() => singleEntry && onRename(singleEntry)}
      />
      <div className="mx-2 my-1 h-px bg-white/10" />
      <Item icon={<Copy size={14} />} label="Copy" testid="files-context-menu-copy" onClick={onCopy} />
      <Item icon={<Move size={14} />} label="Move…" testid="files-context-menu-move" onClick={onMove} />
      <Item icon={<Download size={14} />} label={downloadLabel} testid="files-context-menu-download" onClick={onDownload} />
      <div className="mx-2 my-1 h-px bg-white/10" />
      <Item icon={<Trash2 size={14} />} label="Delete" testid="files-context-menu-delete" onClick={onDelete} />
      {handlers.length > 0 && size === 1 && singleEntry && (
        <>
          <div className="mx-2 my-1 h-px bg-white/10" />
          <div className="px-3 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-white/40">
            Open with
          </div>
          {handlers.map((handler) => (
            <button
              key={handler.appId}
              type="button"
              onClick={() => onPickHandler(handler, singleEntry)}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-white/80 hover:bg-white/10"
              data-testid="files-open-with"
              data-app={handler.appId}
            >
              {/* The TARGET app's own manifest icon — a hidden handler like
                  html-viewer has no dock icon but still shows its glyph. */}
              <AppIcon name={handler.icon} size={14} className="shrink-0" />
              <span className="flex-1">Open with {handler.label}</span>
              {handler.selected ? (
                <Check size={14} className="shrink-0 text-white/70" data-testid="files-open-with-check" />
              ) : (
                <span className="w-[14px] shrink-0" />
              )}
            </button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}
