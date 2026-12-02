// Drag-and-drop move/copy for the Files app (008). The payload — the dragged
// items' absolute VFS paths plus the source instance's folder — travels in a
// custom MIME on the native DataTransfer. Built-in apps render inline in one
// document (Window.tsx), so the DataTransfer is document-global: a drag started
// in one Files instance can be dropped in another with no bridge (ADR-1).
//
// Disambiguated from the OS-file upload path by the MIME set: an OS drag sets
// "Files", an in-app row drag sets VFS_DND_MIME and never "Files". The two are
// mutually exclusive by construction, so the preserved upload path is untouched
// (FR-013 / design D4).

import type { VfsEntry } from "@/os/types";
import { parentOf } from "./selection";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

/** The custom MIME a Files row drag carries. */
export const VFS_DND_MIME = "application/x-bos-vfs-paths";

/** The data carried by an in-progress VFS drag. */
export interface DragPayload {
  /** Absolute VFS paths of the dragged items (the whole selection). */
  paths: string[];
  /** The cwd of the instance the drag started in (the source folder). */
  sourceCwd: string;
}

export function encodeDragPayload(payload: DragPayload): string {
  return JSON.stringify(payload);
}

/** Parse a drag payload; null when the string is absent, malformed, or empty. */
export function decodeDragPayload(raw: string): DragPayload | null {
  if (!raw) return null;
  // Not JSON: a drag from somewhere else (another app, the OS) — not ours.
  const parsed = parseJsonOrUndefined(raw) as Partial<DragPayload> | null | undefined;
  if (!parsed || typeof parsed.sourceCwd !== "string" || !Array.isArray(parsed.paths)) return null;
  const paths = parsed.paths.filter((p): p is string => typeof p === "string" && p.length > 0);
  if (paths.length === 0) return null;
  return { paths, sourceCwd: parsed.sourceCwd };
}

/** The minimal surface both a DOM DataTransfer and a test double expose. */
export interface DragDataTransfer {
  readonly types: readonly string[];
}

/** True when the drag originates from a Files row (a move/copy), not the OS. */
export function isVfsDrag(dt: DragDataTransfer): boolean {
  return Array.from(dt.types).includes(VFS_DND_MIME);
}

/** True when the drag is an OS-file drop (the preserved upload path). */
export function isUploadDrag(dt: DragDataTransfer): boolean {
  return Array.from(dt.types).includes("Files");
}

/** What a drop resolved to: the op, the destination folder, and the paths to
 *  move/copy. `null` is a clean no-op (FR-012) — an invalid target leaves every
 *  dragged item in place, still selected. */
export type ResolvedDrop = { op: "move" | "copy"; dest: string; paths: string[] } | null;

/** Where a drop landed, from the destination instance's point of view. */
export interface DropTarget {
  /** The folder/file row directly under the drop point, or null for the list
   *  background (the current folder). */
  row: VfsEntry | null;
  /** The destination instance's current folder. */
  cwd: string;
  /** The destination's folder when the drag first entered it. If the live cwd
   *  differs, the destination navigated mid-drag and the drop is a no-op. */
  cwdAtDragEnter: string | null;
}

/** Resolve a drop into an op, or null for a no-op.
 *
 *  Validity is evaluated BEFORE any move/copy decision (PD-3 / SF-3): a file
 *  row, a drop on a dragged item itself, or a drop into a descendant of a
 *  dragged folder is rejected outright — so the naive `parent === dest ? copy
 *  : move` can never misclassify "drag folder A, drop onto A/sub" as a move and
 *  attempt a failing `fs.rename(A -> A/sub/A)`. The op-decision only runs on a
 *  valid dest.
 */
export function resolveDest(target: DropTarget, payload: DragPayload): ResolvedDrop {
  const { row, cwd, cwdAtDragEnter } = target;

  // Mid-drag guard: the destination navigated between drag-start and drop.
  if (cwdAtDragEnter !== null && cwdAtDragEnter !== cwd) return null;

  // Where the drop lands.
  let destFolder: string;
  if (row) {
    if (row.type === "file") return null; // can't move/copy into a file (FR-012)
    destFolder = row.path;
  } else {
    destFolder = cwd; // drop on the list background = the current folder
  }

  // Self / descendant-of-a-dragged-folder — rejected before the op decision.
  for (const p of payload.paths) {
    if (destFolder === p || destFolder.startsWith(p + "/")) return null;
  }

  // All dragged items share one source parent (the selection is scoped to a
  // single folder), so the op is uniform across the selection: same folder is a
  // copy (collision-safe duplicate), a different folder is a move.
  const op = parentOf(payload.paths[0]) === destFolder ? "copy" : "move";
  return { op, dest: destFolder, paths: payload.paths };
}

/** Build the drag ghost — the "N items" preview (FR-009) — and append it to the
 *  real DOM, offscreen. It is `position: fixed` far offscreen, NOT `display:
 *  none`: a display:none element renders a blank drag image in some browsers
 *  (PD-4 / N-2). The caller sets it via dataTransfer.setDragImage and removes it
 *  on the next tick. */
export function buildDragImage(opts: { count: number; op: "move" | "copy"; name: string }): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText =
    "position:fixed;top:-9999px;left:-9999px;z-index:100001;pointer-events:none;" +
    "display:flex;align-items:center;gap:8px;background:rgba(21,23,30,.94);" +
    "border:1px solid rgba(125,211,252,.4);border-radius:10px;padding:7px 9px;" +
    "box-shadow:0 10px 28px rgba(0,0,0,.55);font:11px/1.4 system-ui,sans-serif;color:rgba(255,255,255,.9);";
  const label = opts.op === "copy" ? "COPY" : "MOVE";
  el.innerHTML =
    `<span style="display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;` +
    `padding:0 5px;border-radius:999px;background:rgba(56,189,248,.2);border:1px solid rgba(125,211,252,.45);` +
    `font-size:10px;font-weight:800;color:#7dd3fc;">${opts.count}</span>` +
    `<span>${opts.count === 1 ? "item" : "items"}</span>` +
    `<span style="font-size:9px;font-weight:800;letter-spacing:.05em;color:#7dd3fc;">${label}</span>`;
  document.body.appendChild(el);
  return el;
}
