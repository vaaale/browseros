# Docs

The **Docs** app is BrowserOS's built‑in **documentation reader**. It renders the
project documentation — the same pages you're reading now — with full Markdown,
right inside the OS.

---

## Using it

- Use the **Usage / Developer** switch at the top of the sidebar to choose which
  documentation tree to read:
  - **Usage** — end‑user help (the desktop, the apps, the assistant, settings…).
  - **Developer** — technical docs for people (and the developer agent) extending
    or modifying BOS.
- Browse the **collapsible tree**: click a folder to expand or collapse it, click
  a page to read it in the main area.

- **Screenshots and diagrams render inline**, alongside the text. They're served
  from the same version of the documentation as the page you're reading, so a
  page and its pictures never disagree.

It's a **read‑only reader** — there's no editing inside the app.

---

## Where the content comes from

The Docs app renders the repository's documentation trees:

- `docs/usage/**` — this user guide.
- `docs/dev/**` — the developer documentation.

These are **source files** that ship with BOS, so the docs always match the
version of BOS you're running. When the assistant adds, changes, or removes an app
or feature, it updates these pages as part of the change (by editing the source via
the developer sub‑agent) — so the in‑OS docs stay current as your BOS evolves,
including pages describing apps you asked it to build.

**Installed apps bring their own docs.** An app you install from a marketplace (or
build yourself) carries its documentation inside the app, in the same two trees —
so once it's installed, its pages appear here automatically, in a folder named
after the app, under both **Usage** and **Developer**. Uninstall the app and its
pages disappear with it. Nothing is copied into BOS's own documentation.

> **Tip.** While previewing a version of BOS (see *Live version control*), the Docs
> app shows *that* version's documentation, so you can read exactly what changed
> before you promote it.
