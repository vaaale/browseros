"use client";
import { ExternalLink, Pencil, Copy, Move, Download, Trash2, Folder, SlidersHorizontal } from "lucide-react";
import type { VfsEntry } from "@/os/types";
import type { Selection } from "./selection";
import type { CapableApp, FileAnswer } from "@/os/associations";
import { AppRow, DefaultBadge, MenuDivider, MenuHeader, MenuItem, MenuSection, MenuShell } from "@/components/apps/open-with/menu";

// The full right-click menu (008, design D3, Q2=A). Generalizes the old
// Download-only CursorMenu: it acts on the WHOLE selection, enables batch
// actions (Copy / Move / Download / Delete) for any non-empty selection and
// greys the single-only ones (Open / Rename) for >1. The one-item case is a
// length-1 selection, so every pre-existing action behaves exactly as before
// (FR-013 / SC-005). The container and rows are the shared Open-with menu pieces
// (src/components/apps/open-with, 086), also used by the Event Viewer; the
// `document.body` portal + viewport clamp and the `files-context-menu` testid are
// preserved verbatim (R3).
//
// Note: no keyboard-shortcut hints are rendered as button text — the existing
// `files-context-menu-download` contract (036/037) asserts its text is exactly
// "Download" / "Download as zip", so the label must be the button's full text.

interface ContextMenuProps {
  x: number;
  y: number;
  selection: Selection;
  /** The sole selected entry (null when 0 or >1) — drives single-only actions. */
  singleEntry: VfsEntry | null;
  /** What Open uses and Open with lists for the single file (086) — null while
   *  the lookup is out, or when it failed (the group is then not drawn). */
  answer: FileAnswer | null;
  /** Bumped when the menu's contents change size (the async lookup lands after
   *  first paint, so the clamp has to re-measure). */
  contentKey: number;
  onOpen: (entry: VfsEntry) => void;
  onRename: (entry: VfsEntry) => void;
  onCopy: () => void;
  onMove: () => void;
  onDownload: () => void;
  onDelete: () => void;
  onPickHandler: (app: CapableApp, entry: VfsEntry) => void;
  /** Open it in the Files app's own preview/editor — the entry every file has. */
  onOpenHere: (entry: VfsEntry) => void;
  /** Open Settings → Associations at this file, to change the default app. */
  onChangeDefault: (entry: VfsEntry) => void;
}

export function ContextMenu({
  x,
  y,
  selection,
  singleEntry,
  answer,
  contentKey,
  onOpen,
  onRename,
  onCopy,
  onMove,
  onDownload,
  onDelete,
  onPickHandler,
  onOpenHere,
  onChangeDefault,
}: ContextMenuProps) {
  const size = selection.paths.size;
  const multi = size > 1;
  const header = size === 0 ? "Nothing selected" : size === 1 ? "1 item" : `${size} items selected`;
  const downloadLabel = size === 1 && singleEntry?.type === "dir" ? "Download as zip" : "Download";

  return (
    <MenuShell x={x} y={y} contentKey={contentKey} testid="files-context-menu">
      <MenuHeader>{header}</MenuHeader>
      <MenuItem
        icon={<ExternalLink size={14} />}
        label="Open"
        hint={size === 1 && singleEntry?.type === "file" && answer ? (answer.open?.label ?? "Files") : undefined}
        testid="files-context-menu-open"
        disabled={multi}
        onClick={() => singleEntry && onOpen(singleEntry)}
      />
      <MenuItem icon={<Pencil size={14} />} label="Rename…" testid="files-context-menu-rename" disabled={multi} onClick={() => singleEntry && onRename(singleEntry)} />
      <MenuDivider />
      <MenuItem icon={<Copy size={14} />} label="Copy" testid="files-context-menu-copy" onClick={onCopy} />
      <MenuItem icon={<Move size={14} />} label="Move…" testid="files-context-menu-move" onClick={onMove} />
      <MenuItem icon={<Download size={14} />} label={downloadLabel} testid="files-context-menu-download" onClick={onDownload} />
      <MenuDivider />
      <MenuItem icon={<Trash2 size={14} />} label="Delete" testid="files-context-menu-delete" onClick={onDelete} />
      {answer && size === 1 && singleEntry?.type === "file" && (
        <>
          <MenuDivider />
          <MenuSection>Open with</MenuSection>
          {answer.capable.map((app) => (
            <AppRow
              key={app.appId}
              icon={app.icon}
              label={`Open with ${app.label}`}
              isDefault={answer.open?.appId === app.appId}
              testid="files-open-with"
              appId={app.appId}
              defaultTestid="files-open-with-default"
              onClick={() => onPickHandler(app, singleEntry)}
            />
          ))}
          {/* The Files app's own preview/editor is what Open falls back to, so it is
              always one of the ways to open a file — even when another app is the
              default. Not a declared handler, and not offered as a Settings choice. */}
          <button
            type="button"
            onClick={() => onOpenHere(singleEntry)}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-white/80 hover:bg-white/10"
            data-testid="files-open-with-files"
          >
            <Folder size={14} className="shrink-0 text-white/60" />
            <span className="flex-1">Open with Files</span>
            {!answer.open ? <DefaultBadge testid="files-open-with-default" /> : null}
          </button>
          {/* Opening a file with an app never changes the default; this is where it is changed. */}
          <MenuItem icon={<SlidersHorizontal size={14} />} label="Change default…" testid="files-open-with-change-default" onClick={() => onChangeDefault(singleEntry)} />
        </>
      )}
    </MenuShell>
  );
}
