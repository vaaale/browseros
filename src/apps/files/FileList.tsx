"use client";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, FileText, Image as ImageIcon } from "lucide-react";
import type { VfsEntry } from "@/os/types";
import type { Selection, Rect } from "./selection";

const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** Why a row is highlighted as freshly created by a move/copy: it was moved
 *  into the view (the "MOVED" chip) or created by a copy (the "NEW" chip) —
 *  PD-4 / N-3 keep the two distinct rather than lumping both into "NEW". */
export type FreshReason = "moved" | "created";

interface FileListProps {
  entries: VfsEntry[];
  loading: boolean;
  selection: Selection;
  fresh: Record<string, FreshReason>;
  /** Path of the folder row that is the current, valid drop target. */
  dropRow: string | null;
  onRowClick: (e: React.MouseEvent, entry: VfsEntry) => void;
  onRowDoubleClick: (entry: VfsEntry) => void;
  onRowContextMenu: (e: React.MouseEvent, entry: VfsEntry) => void;
  onListContextMenu: (e: React.MouseEvent) => void;
  onEmptyClick: () => void;
  onMarqueeSelect: (order: string[], rowRects: (Rect | null)[], rect: Rect, additive: boolean) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onRowDragStart: (e: React.DragEvent, entry: VfsEntry) => void;
  onDragEnd: () => void;
}

/** The row-list view (008, design D2, Q1=B) — replaces the icon-tile grid.
 *
 *  The gesture split is decided by the pointer-down TARGET (R2): a row-origin
 *  gesture is a native move/copy drag (rows are `draggable`) or a click
 *  (plain / shift / ctrl-cmd / double / context), and an empty-list-space-origin
 *  gesture is the marquee. A row is not the background, so the two paths never
 *  overlap. */
export function FileList({
  entries,
  loading,
  selection,
  fresh,
  dropRow,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onListContextMenu,
  onEmptyClick,
  onMarqueeSelect,
  onSelectAll,
  onClearSelection,
  onRowDragStart,
  onDragEnd,
}: FileListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  // Raw marquee coordinates, kept in a ref so pointer-up reads the latest value
  // without depending on a re-render having landed first.
  const marqueeRef = useRef<null | { pointerId: number; startX: number; startY: number; raw: Rect | null }>(null);
  const [marquee, setMarquee] = useState<Rect | null>(null);

  const setRowRef = (path: string, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(path, el);
    else rowRefs.current.delete(path);
  };

  const rectFrom = (x0: number, y0: number, x1: number, y1: number): Rect => ({
    top: Math.min(y0, y1),
    bottom: Math.max(y0, y1),
    left: Math.min(x0, x1),
    right: Math.max(x0, x1),
  });

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // Take keyboard focus on ANY pointer-down in the list — row or background —
    // before the marquee branch below preventDefaults its way past the browser's
    // own focus handling (FR-005). Without this the list is `tabIndex`-focusable
    // but never actually focused by a pointer gesture, so its keydown handler
    // never runs and Ctrl/Cmd+A after a click or a marquee is a no-op. Focus
    // must not scroll the list back to the row the browser thinks is relevant.
    listRef.current?.focus({ preventScroll: true });
    if ((e.target as HTMLElement).closest("[data-rowsel]")) return; // row = drag/click, not marquee
    const el = listRef.current;
    if (!el) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    marqueeRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, raw: null };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const m = marqueeRef.current;
    if (!m || m.pointerId !== e.pointerId) return;
    const dx = e.clientX - m.startX;
    const dy = e.clientY - m.startY;
    // Movement threshold so a plain click on empty space (which clears the
    // selection) does not flash a zero-size marquee.
    if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    const raw = rectFrom(m.startX, m.startY, e.clientX, e.clientY);
    m.raw = raw;
    setMarquee(raw);
  };

  const endMarquee = (e: React.PointerEvent) => {
    const m = marqueeRef.current;
    if (!m || m.pointerId !== e.pointerId) return;
    marqueeRef.current = null;
    const el = listRef.current;
    if (el && el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    const raw = m.raw;
    setMarquee(null);
    if (!raw) {
      onEmptyClick(); // a plain click on empty space clears the selection
      return;
    }
    const order = entries.map((en) => en.path);
    const rowRects = order.map((p) => {
      const r = rowRefs.current.get(p)?.getBoundingClientRect();
      return r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right } : null;
    });
    onMarqueeSelect(order, rowRects, raw, e.ctrlKey || e.metaKey);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      onSelectAll();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClearSelection();
    }
  };

  return (
    <div
      ref={listRef}
      data-testid="files-list"
      tabIndex={0}
      className="relative h-full overflow-auto outline-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endMarquee}
      onPointerCancel={endMarquee}
      onContextMenu={onListContextMenu}
      onKeyDown={onKeyDown}
    >
      <div className="flex min-h-full flex-col gap-px p-2">
        {entries.map((entry) => {
          const selected = selection.paths.has(entry.path);
          const freshReason = fresh[entry.path];
          const isDrop = dropRow === entry.path;
          return (
            <div
              key={entry.path}
              ref={(el) => setRowRef(entry.path, el)}
              data-testid="files-entry"
              data-name={entry.name}
              data-rowsel={entry.path}
              data-selected={selected ? "true" : undefined}
              draggable
              title={entry.name}
              onDragStart={(e) => onRowDragStart(e, entry)}
              onDragEnd={onDragEnd}
              onClick={(e) => onRowClick(e, entry)}
              onDoubleClick={() => onRowDoubleClick(entry)}
              onContextMenu={(e) => onRowContextMenu(e, entry)}
              className={[
                // Width cap (FR-017, Q3=B): rows stop at ~65% of the list
                // width and stay left-aligned, so the band to their right is
                // always reachable empty space for the marquee to start in.
                // The name truncates within the cap; the list container itself
                // stays full-width so the marquee keeps the full coordinates.
                "flex h-[37px] max-w-[65%] select-none items-center gap-2 rounded-md px-2 text-xs transition-colors",
                isDrop
                  ? "bg-sky-400/10 ring-1 ring-sky-400/60"
                  : selected
                    ? "bg-white/15"
                    : "hover:bg-white/5",
              ].join(" ")}
            >
              {entry.type === "dir" ? (
                <Folder size={16} className="shrink-0 text-sky-300" />
              ) : IMAGE_RE.test(entry.name) ? (
                <ImageIcon size={16} className="shrink-0 text-emerald-300" />
              ) : (
                <FileText size={16} className="shrink-0 text-white/60" />
              )}
              <span
                className={`min-w-0 flex-1 truncate ${
                  freshReason ? "text-sky-300" : selected ? "text-white" : "text-white/70"
                }`}
              >
                {entry.name}
              </span>
              {freshReason && (
                <span className="shrink-0 rounded border border-sky-300/35 px-1 text-[9px] font-bold uppercase tracking-wide text-sky-300">
                  {freshReason === "moved" ? "Moved" : "New"}
                </span>
              )}
              {isDrop && (
                <span className="shrink-0 rounded-full border border-sky-300/40 bg-[#15171e]/90 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                  drop to move
                </span>
              )}
            </div>
          );
        })}
        {!loading && entries.length === 0 && (
          <div className="py-10 text-center text-xs text-white/40">This folder is empty</div>
        )}
      </div>

      {marquee &&
        createPortal(
          <div
            data-testid="files-marquee"
            className="pointer-events-none fixed z-[100003] rounded-sm border-[1.5px] border-sky-300/80 bg-sky-400/15"
            style={{
              left: marquee.left,
              top: marquee.top,
              width: marquee.right - marquee.left,
              height: marquee.bottom - marquee.top,
            }}
          />,
          document.body,
        )}
    </div>
  );
}
