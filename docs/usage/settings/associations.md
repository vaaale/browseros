# Settings → Associations

Choose which app **opens** a file when you double-click it, or an event when you
click it in the Event Viewer — and see, for any file, which apps *could*. The tab
has two sections: **Files** and **Events**.

BrowserOS works the way a desktop does. Two things are different on purpose:

| | What it does |
|---|---|
| **Open** (double-click a file in Files, or the assistant opening it) | Opens the file in **one** app: the default you chose here. If you haven't chosen one for that kind of file, it opens in the Files app itself — an image in its preview, anything else in its text editor — exactly as before. |
| **Open with** (right-click a file) | Lists **every** app that can open that file — each as *Open with \<App\>*, and *Open with Files* last. Picking one opens the file there **once**. It never changes your default. |

Your defaults are changed here, and only here (the assistant can also change them
for you: "open my markdown files with the editor from now on").

## Choosing a default

**Add association** opens a small form:

1. Type what the default is for. Any of:
   - an **extension** — `.md`, `.log`;
   - a **MIME type** — `text/markdown`, `image/png`;
   - a **MIME family** — `video/*` covers every kind of video with one choice.
2. The line under the field says what BrowserOS made of it — for `.log`:
   *files named \*.log are text/x-log, a kind of text/plain*.
3. Pick the app. **Only apps that said they can handle that kind of file are
   offered**, so a default can never point at an app that doesn't understand the
   file. If none can, the form says so.

One app per row. To change it, pick another in the row's list; to remove a default,
use the **✕**.

### Which row wins

A file uses the **first** that applies: its **extension**, then its **exact type**,
then its **family**. A `.html` row beats a `text/html` row beats a `text/*` row. A
type's *parents* are not consulted for Open — a `text/plain` row covers `.txt`
files, not Python files; use `text/x-python`, `.py` or `text/*` for those (they all
still appear under *Open with*).

The last line of the list states the fallback — *Files — image preview, or text
editor* — so what the tab shows is always what Open does.

### A row marked amber

An app you chose can stop being usable: uninstalled, or no longer declaring the
type. The row says so, and **until you pick another app or remove it, files open in
the Files app** — never in a window that can't show them.

## Check a file

Type a file's path (or choose **Change default…** in a file's right-click menu in
Files, which opens this tab with that file already checked) to see what BrowserOS
knows about it:

- its **type**, the types it is *a kind of*, and whether that came from its
  extension, its name or its contents;
- **Open uses** — the app, and which of your rows chose it, or the Files app and
  which keys had nothing set;
- **Can open it** — every app that can handle it;
- a button for each row you could add for it — *Associate .py…*,
  *Associate text/x-python…*, *Associate text/\*…*.

## Events

The **Events** section lists every event type BrowserOS knows — the ones whatever
sends events says it sends (so a type is listed before the first one has ever
arrived), plus any that has been seen but that nothing declared (marked
*undeclared*) — grouped by namespace.

Each row has one list: **Event Viewer — nothing set** (the event opens in the
Event Viewer's own detail view), each app that can handle that event, and — for an
event that refers to a file — **Open the file — its own default**. A **namespace
row** (*Every event in this namespace*, e.g. `com.bos.self-heal.*`) sets one app
for the whole group at once; a type under it that you haven't set itself shows what
its namespace gives it (*Build Studio — from com.bos.self-heal.\**), and a row with a
choice of its own is badged *own association*. A type's own choice beats its
namespace's.

Right-click → **Open with** on an event lists every app that can handle it, whatever
is set here, and never changes it. **Change default…** in that menu opens this
section at that event.
