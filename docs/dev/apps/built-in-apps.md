# Built-in apps

Built‑in apps are **first‑class React components compiled into the BOS bundle** —
the OS's own apps (Files, Browser, Assistant, Memory, Docs, Settings). They differ
from [installed apps](installed-apps.md), which are sandboxed iframes served from
GitFS.

---

## Anatomy

Each built‑in app is a self‑describing folder `src/apps/<id>/`:

- **`manifest.ts`** — `export default` an `AppManifest`. **The folder name must
  equal the `id`.** Use a valid lucide `icon`, `defaultWidth`/`defaultHeight`,
  `order?` (desktop/dock position), and `singleton?`.
- **`index.tsx`** — `"use client"`, `export default` a component taking `AppProps`
  `{ windowId, appId, params }`. Keep content **text‑selectable**.

---

## Auto-discovery (`tools/gen-apps.mjs`)

There is **no central registry to edit**. `tools/gen-apps.mjs` runs on
`predev`/`prebuild` (or `npm run gen:apps`) and scans `src/apps/*`, writing two
gitignored files:

- `src/apps/_manifests.generated.ts` → consumed by `src/os/apps.ts`
  (`BUILTIN_APPS`, sorted by `order` then name).
- `src/apps/_components.generated.ts` → consumed by
  `src/components/apps/registry.tsx` (`getAppComponent(id)`).

So **dropping a folder** under `src/apps/` is all it takes — the same "an app is a
folder with a manifest" model as installed apps.

---

## The shipped built-ins

| id | name | icon | order | singleton | notes |
|---|---|---|---|---|---|
| `files` | Files | `Folder` | 10 | no | VFS browser/editor; multi‑select, whole‑selection context menu, drag‑and‑drop move/copy (incl. cross‑window) → [files.md](./files.md); image preview; set‑wallpaper; "Open with" → [file-handlers.md](./file-handlers.md) |
| `browser` | Browser | `Globe` | 20 | no | proxy web view |
| `chat` | **Assistant** | `Bot` | 30 | yes | the CopilotKit chat |
| `memory` | Memory | `Brain` | 40 | yes | user profile + agent memory editor |
| `docs` | Docs | `BookOpen` | 50 | yes | in‑OS docs hub reader; text via `/api/docs`, embedded images via `/api/docs/asset/[...path]` — see [`docs/README.md`](../../README.md) § "Screenshots and other images" |
| `settings` | Settings | `Settings` | 60 | yes | config tabs |
| `marketplace` | Marketplace | `Store` | — | yes | browse every content source, install items, adopt specs — master-detail UI, see [marketplace-app.md](./marketplace-app.md) |

> Note the built‑in chat app's `id` is **`chat`** but its display name is
> **"Assistant"**. Launch it with `bos_app_launch("chat")`.

---

## Declaring file-type handlers (`fileHandlers`)

A manifest can declare which MIME types the app can **render** and/or **edit**.
The OS's file-handler registry derives "which apps open this type?" from every
installed app's declarations, so the Files app's "Open with" menu and its
double-click behavior pick the app up with **no core code change**:

```typescript
const manifest: AppManifest = {
  id: "html-viewer",
  // …
  fileHandlers: [
    {
      type: "text/html",              // exact base type, or a family prefix ("image/")
      capabilities: ["render"],       // "render" (preview) and/or "edit"
      label: "Web View",              // shown as "Open with Web View"; defaults to `name`
      default: true,                  // initial selected handler for the type
      paramShape: { url: "raw", title: "basename" },
    },
  ],
};
```

- **`type`** — matched against the file's base MIME type (parameters stripped on
  both sides) from the map in `src/os/file-handlers.ts`. A trailing slash makes
  it a family prefix: `image/` covers `image/png`, `image/webp`, ….
- **`capabilities`** — only a **render**-capable handler can be the *selected*
  (double-click) handler for a type; an edit-only handler is still offered in
  "Open with" as a one-shot choice.
- **`default`** — the selected handler until the user picks another from
  "Open with"; their choice persists in `data/system/file-handlers.json`.
- **`paramShape`** — which optional contract fields to include in the launch.
  `url: "raw"` applies to **built-in handlers only** (an iframe app's `src` is
  always its own `manifest.url`).

The same field works verbatim in an installed app's `app.json`. What the OS
hands your app when the user opens a file with it — and what your app owes in
return — is the **open-file launch contract**: see
[file-handlers.md](./file-handlers.md).

---

## Persistence

If an app needs server‑side persistence, add a `server-only` store under
`src/lib/...` writing under `data/…` (atomic via `writeFileAtomic`) plus an
`/api/...` route, and call it from the client with `fetch`. Prefer an existing
storage layer (config namespace, VFS, memory/skills) over inventing a new path —
see [Design heuristics](../design-heuristics.md).

---

## Recipe: add a built-in app

1. `src/apps/<id>/manifest.ts` — `export default` an `AppManifest` (`id` == folder
   name; valid `icon`).
2. `src/apps/<id>/index.tsx` — `"use client"`, default‑export an `AppProps`
   component. Keep text selectable.
3. Done — `gen-apps.mjs` discovers it (runs on `predev`/`prebuild`); it appears on
   the desktop/dock and is launchable via `bos_app_launch`.
4. If it needs persistence, add a server store + `/api/...` route.
5. Update `docs/usage`/`docs/dev` (served by the Docs app) and, if it adds tools, `tool-manifest.ts`.
