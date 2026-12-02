# Files app — multi-selection & drag-and-drop

How the Files app (`src/apps/files/`) supports multi-item selection, a whole‑
selection context menu, and move/copy drag‑and‑drop — including **across two
open Files instances**. Spec: `user-specs/filesystems/008-files-multiselect-dragdrop`.
User-facing guide: [usage/apps/files.md](../../usage/apps/files.md).

The UI surface is a **row list** (not the old icon-tile grid) plus a **full
right-click menu**. Built-in apps render **inline in one document**
(`Window.tsx`), which is what makes both the cross-window drag (shared
`DataTransfer`) and the both-views-update channel (same-`window` `CustomEvent`)
possible with **zero** changes to `Window.tsx`, `os-store.ts`, or `manifest.ts`.

---

## Module map (`src/apps/files/`)

| File | Responsibility |
|---|---|
| `index.tsx` | State owner / orchestrator. Owns `cwd`, `entries`, `selection`, `fresh`, `menu`, `movePicker`, `uploadOver`/`vfsOver`, `dropRow`. Re-dispatches the drag handlers (VFS branch first, then the preserved upload path). Renders `<FileList>` + `<ContextMenu>` + `<FolderPicker>` and the overlays/toast. |
| `selection.ts` | Pure, framework-free selection model (anchor + `Set` keyed by absolute `VfsEntry.path`): `plainClick`, `shiftRange`, `toggle`, `selectAll`, `marqueeSelect` (rect∩row on **both** axes), `prune`, plus `parentOf`/`baseName`/`uniqueSiblingName`. Unit-tested without a DOM. |
| `dnd.ts` | The VFS drag payload: `VFS_DND_MIME` (`application/x-bos-vfs-paths`), `encodeDragPayload`/`decodeDragPayload`, `isVfsDrag`/`isUploadDrag` (mutually exclusive by MIME), `resolveDest` (validity **before** the move/copy decision), and `buildDragImage` (offscreen ghost in the real DOM). Unit-tested. |
| `vfs-sync.ts` | The same-document refresh channel: `emitVfsChanged(detail)` + `useVfsChanged(handler)`. The **single** refresh trigger for every instance, including the one that made the change (no double fetch). |
| `FileList.tsx` | The row list. Per-row gestures disambiguated by the **pointer-down target**: a row-origin gesture is a native `draggable` move/copy or a click (plain/shift/ctrl/dblclick/context); an empty-list-space-origin gesture is the marquee (pointer-captured, portalled to `document.body` as a `position: fixed` overlay so its coordinates line up with `clientX`/`clientY`).. Rows are **width-capped at `max-w-[65%]`** so that empty space always exists to start a marquee in — see below. |
| `ContextMenu.tsx` | The full menu (generalized `CursorMenu`): `document.body` portal + viewport clamp preserved, `data-testid="files-context-menu"` kept. Open/Rename are single-only (greyed for >1); Copy/Move/Download/Delete are batch; for a single file the menu names the app Open will use, lists **every** app that can open it under "Open with" (the default marked, then "Files" — its own preview/editor — last), and picking one opens it once without changing the default ([associations.md](./associations.md)). |
| `FolderPicker.tsx` | The "Move…" destination chooser — a `document.body`-portalled popover (same chrome + viewport clamp as `ContextMenu`) that **browses** to the destination instead of asking for a typed VFS path. See below. |

Deliberately **not** modified: `manifest.ts` (multi-instance already works; no
`singleton`), `Window.tsx` (relied on for inline/same-document rendering), and
`os-store.ts` (no drag or VFS-change state added here).

---

## The row width cap is what makes the marquee reachable (FR-017)

Each row in `FileList.tsx` carries `max-w-[65%]`, so rows stop at ~65% of the
list's content width and stay left-aligned (the name truncates within the cap).
The **list container stays full-width** — the cap is on the row, not the
container — so the marquee overlay keeps the full coordinate space.

This is not cosmetic. The gesture split is decided by the **pointer-down
target**: on a row → native `draggable` move/copy or a click; on empty list
background → marquee. As originally shipped the rows rendered full-width, so the
only empty background was the strip below the last row; in any folder whose
items filled the window there was **no reachable empty space at all**, and every
click-and-drag became a file drag. The cap guarantees a persistent empty band to
the right of every row, so the two pointer-down targets are always both
reachable.

> Changing the cap (or restoring full-width rows) silently disables the marquee.
> `e2e/…spec.ts` › *"a marquee started in the empty band right of the capped
> rows"* asserts both the cap and the gesture, and is the regression guard.

**The cap is also why `marqueeSelect` tests both axes.** The hit test once
compared only the vertical spans, on the (then-true) assumption that full-width
rows always overlap horizontally. Under the cap that assumption is false and the
consequence is the reserved band itself: pressing in the band and dragging
straight down it selected every row the rectangle passed, because horizontal
overlap was never checked. A row is selected only when the marquee intersects
its `getBoundingClientRect()` box on **both** axes.

**The list takes focus on pointer-down.** `FileList`'s `onPointerDown` calls
`listRef.current?.focus({ preventScroll: true })` before anything else. The list
is `tabIndex={0}`, but the marquee branch `preventDefault()`s, which suppresses
the browser's own focus-on-mousedown — so without the explicit call the list is
never focused by a pointer gesture, its `onKeyDown` never runs, and a real
Ctrl/Cmd+A after a click or a marquee does nothing (FR-005). A test that focuses
the list programmatically before pressing the key cannot see this; the e2e case
*"ctrl/cmd+A works after a marquee with no programmatic focus"* deliberately
does not.

---

## "Move…" browses to its destination (no `window.prompt`)

`ContextMenu`'s **Move…** opens `FolderPicker`, seeded at the instance's own
`cwd`, and never asks for a typed VFS path:

- **Enter** a folder by clicking its row (the list is `fsClient.list(path)`
  filtered to `type === "dir"` — no new server op).
- **Go up** with the Up button, or jump with the **breadcrumb** (`root / a / b`,
  the same crumb model the toolbar renders).
- **Confirm** with *Move here*, which targets the folder currently shown. It is
  disabled for a destination `resolveDest` would refuse — the *same* predicate
  the drop path uses, so the chooser greys exactly what a drag would reject.

The paths are captured when the picker opens, so a background refresh (another
instance moving something) cannot change what *Move here* acts on. Escape,
Cancel, or an outside click dismiss it. `window.prompt` remains only for New
folder / New file / Rename — none of which take a **path**.

---

## The two drag paths, disambiguated by MIME (FR-013)

An OS file drag sets `DataTransfer.types ∋ "Files"` → the **preserved** upload
path (`uploadFiles` → `fsClient.upload`), byte-for-byte. An in-app row drag sets
`VFS_DND_MIME` and never `"Files"` → move/copy. `isVfsDrag` is checked **first**
in `onDragOver`/`onDrop`, so the two are mutually exclusive by construction.

> **PD-1:** `onDragOver` **must** `preventDefault()` for the VFS drag, or the
> browser rejects the target and `drop` never fires. The e2e asserts the drop
> fires on both a same-instance and a cross-instance target.

## Move vs. copy, collision-safe (ADR-2)

`resolveDest` picks the op from the paths: all dragged items share one source
parent (the selection is scoped to a folder), so `parentOf(p) === destFolder ?
copy : move` is uniform. Same folder (including cross-instance same folder) →
**copy**; different folder → **move**.

Validity is evaluated **before** the op decision (PD-3): a file row, a drop on a
dragged item itself, or a drop into a descendant of a dragged folder is a clean
no-op (FR-012) — so "drag folder A, drop onto A/sub" can never be misclassified
as a failing move. A mid-drag navigation of the destination (its `cwd` changed
since the drag entered) is also a no-op.

The two ops are **first-class server functions** (`src/os/vfs.ts`), not client
compositions:

- `vfs.copy(from, destFolder)` — collision-safe recursive `fs.cp`.
- `vfs.move(from, destFolder)` — collision-safe `fs.rename`, on **both**
  branches: an unmounted destination picks its unique name from `fs.readdir`,
  a **mounted** one from `backend.list()`. `rename(2)` replaces its destination
  silently, so the mounted branch calling `backend.rename` with the plain
  basename destroyed whatever already sat there. One helper
  (`uniqueSiblingAmong`) decides the name for every branch of both ops.

Both take the destination **folder** and return the **resolved destination
path** (a non-colliding `name (n).ext` sibling, so a copy/move never
overwrites). Cross-mount is refused, consistent with `rename`. They surface as
`case "copy"` / `case "move"` in `src/app/api/fs/route.ts` and
`fsClient.copy` / `fsClient.move` in `src/lib/os-client.ts` (mirroring
`rename`, returning `{ ok, to }`).

## Both views update without a manual refresh (FR-016 / SC-006)

After a successful move/copy, the operating (destination) instance
`emitVfsChanged({ affected, destCwd })`. Every inline instance's
`useVfsChanged` re-fetches **its own** `cwd` and `prune`s its selection to
still-existing paths — so the source view drops the moved items and the
destination shows them, with no os-store mutation and no server event bus. The
operating instance relies on this same event to refresh (it does not also
self-refresh, avoiding a double fetch — PD-4).

`fresh` marks the rows just created by a copy/move with a reason — `"created"`
(NEW chip) vs `"moved"` (MOVED chip) — self-clearing after a few seconds.

---

## Tests

- **Unit** (pure functions, no DOM): `tests/apps/files-selection.test.ts`,
  `tests/apps/files-dnd.test.ts`. The server ops have their own:
  `tests/specs/vfs-move-copy.test.ts` drives `vfs.move`/`vfs.copy` through a
  registered mount as well as the plain tree.
- **E2E**: `e2e/008-files-multiselect-dragdrop.spec.ts` — the selection
  gestures (including all three marquee origins: below the last row, the empty
  band right of the width-capped rows, and that band in a folder of **long,
  truncated names** — SC-007 — plus a band-only marquee that must select
  nothing, and Ctrl/Cmd+A after a marquee with no programmatic focus), the
  whole-selection menu and its browse-to-destination Move…, in-window and cross-window move/copy,
  collision-safe naming, the descendant/self/file-row no-ops, the drop-fires-on-
  both-targets assertion (PD-1), and a 50-item drag-drop (SC-003). It drives the
  VFS drag by dispatching a `DataTransfer` carrying `VFS_DND_MIME` as
  `dragover`/`drop` on the target (Playwright can't synthesize a native HTML5
  drag), and opens a second instance via the **desktop icon** double-click (the
  dock button focuses an existing window instead).
