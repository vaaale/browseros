# Files

The **Files** app is a browser for your **virtual file system (VFS)** — your
personal, sandboxed storage inside BOS. It starts with `Documents`, `Pictures`,
and `Desktop` folders.

> **This is your data, not BOS's program files.** The VFS is completely separate
> from BrowserOS's own source code. The assistant's file tools and this app can
> only ever see your files here — never the OS internals.

---

## Navigating

- **Open a folder** — double‑click it.
- **Go up** — the up arrow in the toolbar.
- **Breadcrumbs** — click any segment of the path (starting at **root**) to jump
  there.
- **Refresh** — re‑read the current folder.

Folders, text files, and images each show as a row with a distinct icon.

---

## Selecting multiple items

The file list supports selecting several items at once. The selection is scoped
to the current folder — navigating anywhere clears it.

- **Plain click** — select a single item, clearing any prior selection.
- **Shift‑click** — select the contiguous run of items from your current
  selection down to (or up to) the item you click, inclusive.
- **Ctrl/⌘‑click** — toggle a single item in or out of the selection, leaving
  the rest untouched.
- **Marquee** — press and drag on **empty space** in the list to draw a
  rectangle that selects every row it crosses. Rows stop well short of the
  window edge, so there is always a band of empty space to their right to start
  from — even when every name is long. The rectangle has to actually touch a
  row: one drawn entirely inside that empty band selects nothing. Hold
  **Ctrl/⌘** to add to the current selection instead of replacing it.
- **Ctrl/⌘ + A** — select every item in the folder. (Click anywhere in the list
  first, so the keyboard is aimed at it.)

A chip in the toolbar names the active set (e.g. "3 selected").

---

## Creating, renaming, deleting

- **New folder** / **New file** — the toolbar buttons (you'll be prompted for a
  name; new files start empty).
- **Rename** and **Delete** live in the [right‑click menu](#the-right-click-menu)
  below (delete asks you to confirm, naming the items or their count).

---

## Uploading files from your computer

Drag one or more files from your desktop (or another app/window) and drop them
anywhere in the folder view — they upload into the **currently open folder**. A
banner shows upload progress; the listing refreshes automatically once the
upload finishes.

## The right-click menu

**Right‑click** one or more items to open its menu. It acts on the **whole
selection**: batch actions apply to every selected item at once, while the
single‑item actions (**Open**, **Rename…**) are greyed out when more than one
item is selected.

- **Open** — open a file (in its handler app or the in‑app viewer) or enter a
  folder. Single item only.
- **Rename…** — rename a single item.
- **Copy** — duplicate the selection in the current folder, giving any name
  collision a non‑colliding suffix.
- **Move…** — move the selection to another folder. A small chooser opens on
  the folder you are in: click a sub‑folder to go into it, use the ↑ button or
  the breadcrumb to go back out, then press **Move here**. (**Move here** is
  greyed out for a destination the move can't use — a folder you're moving, or
  something inside it.)
- **Download** — **Download** saves a file to your computer; **Download as
  zip** bundles a folder's entire contents (including nested subfolders) into
  a `.zip` and downloads that instead.
- **Delete** — remove the selection (you'll be asked to confirm).

With exactly one item selected, every entry is enabled and behaves as a
one‑item operation.

---

## Moving and copying (drag-and-drop)

Drag an item — or a whole selection — to move or copy it. The drag carries the
entire selection (its ghost shows a count).

- **Drop onto a different folder** — moves the items into it.
- **Drop back into the same folder** (or onto the empty area of the current
  folder) — copies them, with non‑colliding names; an existing file is never
  overwritten.
- **Drop across two open Files windows** — the same gesture works between two
  separately‑open Files instances: drag a selection out of one window and drop
  it into a folder in another, and **both** windows update automatically (no
  manual refresh).

Dropping onto a file (instead of a folder), onto an item itself, or into one of
its own subfolders is ignored — the items stay exactly where they were and
remain selected. You can also use **Copy** / **Move…** from the right‑click
menu instead of dragging.

> Dropping files **from your desktop** (or another app) still **uploads** them
> into the current folder, as before — only drags that begin on a row inside
> the list are moves or copies.

---

## Viewing and editing files

Double‑click a file to open it:

- **Text files** open in a simple editor. Edit the content and click **Save**
  (the button enables once you've made a change).
- **Images** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`) are shown as a
  preview. From the preview you can choose **Set as wallpaper** to use the image
  as your desktop background.

Close the viewer with the **✕** button to return to the folder.

---

## What lives in your files

Besides anything you create, some BOS features store data in your VFS so it's
visible and portable:

- **Chat history** — each conversation is a JSON file under
  `Documents/Chats/`.
- **Workflows** — saved under `Workflows/` (used by the Workflow Manager app).

You can inspect these like any other file, but it's usually easier to manage them
from the **Assistant** and **Workflow Manager** apps.

---

## The assistant and your files

The assistant can list, read, write, create, and delete files here on your behalf
(for example, "save these notes to Documents/notes.md"). It confirms destructive
operations. Everything it does is confined to this sandbox.

**[Working with your files](../file-tools/working-with-your-files.md)** covers
this in full: what the assistant can and cannot reach, how it searches and edits,
and why `/Specs` and `/Docs` need an active feature branch before it can write
to them.
