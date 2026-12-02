# App associations — which app opens a file

How an app says "I can handle files of type X", how the user chooses which app
*Open* uses, and what the OS hands the app when it opens a file. Spec:
`user-specs/core-platform/086-app-associations` (it supersedes 036's file-type
handlers). The events half (which app opens an event) lands with the same spec and
is added to this page when it does.

The model is the one Linux desktops use — `xdg-open` and a file manager's "Open
with":

| | **Open** | **Open with** |
|---|---|---|
| Gesture | double-click in the Files app (also the assistant, an event's file) | right-click a file |
| Answers | **one** app: the default the user chose in Settings → Associations — or, when none is set, the Files app's own preview (an image) or text editor, as before | **every** installed app that declared it can handle the file |
| Changes the default? | no | **no** — it opens the file once |
| The default is changed | in Settings → Associations only | — |

Declaring and associating are different things. Any number of apps can *declare*
that they handle a type, and all of them are listed by Open with. Settings →
Associations holds **one app per key**, chosen only from apps that declared it.

---

## What is a "file type"

A **MIME type** — BOS defines no categories of its own ("video", "text",
"archive" are not BOS's words). Where types come from is the host's
**shared-mime-info** database, read by one resolver (`src/lib/mime/`):

1. **The name.** A literal name (`Makefile`), else the longest matching glob
   (`*.tar.gz` beats `*.gz`); case-insensitive unless the database says otherwise.
2. **The content,** only when the name cannot decide (no extension, an unknown one,
   or one two types share like `.ts`): the database's magic rules over the first
   16 KiB; text that matches nothing is `text/plain`; anything else
   `application/octet-stream`.
3. **What it is a kind of.** The database knows `text/x-python` and
   `text/markdown` are kinds of `text/plain`, and that `image/svg+xml` is a kind of
   `application/xml`, which is a kind of `text/plain`. A declaration matches a file
   through its own type **or any type it is a kind of** — so one `text/plain`
   handler handles all of them.

A host without the database does not start (`mime-database` boot step; see
[deployment](../deployment.md)). The Content-Type the raw-file route sends comes
from the same resolver, so what the browser is told and what the OS opens cannot
disagree.

---

## Declaring (the app side)

In the manifest — `fileHandlers` in a built-in's `manifest.ts` or an installed
app's `app.json` (identical). One reader judges it (`src/lib/associations/
declarations.ts`); a bad declaration fails the install naming the file and field.
Full field reference: [built-in-apps.md](./built-in-apps.md#declaring-what-an-app-handles-and-emits).

```ts
fileHandlers: [
  { type: "text/plain", capabilities: ["render", "edit"], label: "Editor", paramShape: { title: "basename" } },
  { type: "video/*",    capabilities: ["render"],         paramShape: { url: "raw", mime: true } },
  { type: ".ipynb",     capabilities: ["edit"] },
]
```

`type` is a MIME type, a family (`video/*`) or an extension. There is **no
`default`** — an app never says what it should be the default for.

## Choosing (the user side)

Settings → Associations (a config namespace, `app-associations`, in
`data/config/app-associations.json`; the assistant's `config_set` reaches it too):

```json
{ "files": { ".md": "agentic-text-editor", "video/*": "html-viewer" } }
```

A key is an extension, an exact MIME type or a family. **Open checks, in order:
the file's extension, its exact type, its family** — the first key with an
association the app can honour wins. Ancestor types are *not* keys: a `text/plain`
association opens `.txt`, not `.py`. An association whose app is no longer
installed, or no longer declares the file, is **skipped** — reported, never a dead
window — and the lookup goes on.

An association can only name an app that declared the key (the config save refuses
anything else, naming both). An app that cannot *render* is never offered: Open
launches with `action: "open"`.

### Derivation, not registration

The registry (`src/lib/associations/registry.ts`) is a pure derivation from the
installed apps, recomputed per request; nothing is cached or persisted. Install or
uninstall an app and the Files menu changes with no restart — there is no stale
copy, and no re-registration to forget.

---

## The routes

| Route | Answers |
|---|---|
| `GET /api/associations/file?path=` | one answer for a file: its `mime` and ancestors, the app Open uses (`open`, with the `key` that chose it), `skipped` associations with reasons, every `capable` app (Open with), and a `configError` when the associations file could not be read |
| `GET /api/associations/candidates?key=` | what a key is (its kind, the types it can be) and the apps that may be chosen for it |
| `GET /api/mime?name=…` | the type each file *name* has (no file is opened) |

The Files app asks `/file` on double-click and on right-click; both paths act on
the same answer.

---

## The open-file launch contract

What the OS hands an app when it opens a file with it, and what the app owes in
return: *when launched with a file, read / preview / edit that file.*

| Field | Always? | Value |
|---|---|---|
| `path` | yes | The file's VFS path, e.g. `/Documents/report.html` |
| `action` | yes | `"open"` (preview/render) or `"edit"` |
| `url` | only if `paramShape.url: "raw"` | The file's raw-bytes URL, `/api/fs/raw/<path>`. **Built-in handlers only.** |
| `title` | only if `paramShape.title: "basename"` | The file's basename |
| `mime` | only if `paramShape.mime: true` | The file's resolved MIME type |

`paramShape` is a **closed vocabulary** the platform interprets uniformly
(`buildLaunchParams`, `src/os/associations.ts`): the mapping from "a file was
opened" to "the params this app wants" is data in the manifest, not a special case
in the Files app. Registering a handler never touches core code.

### Delivery: built-in vs. installed

**Built-in (React component)** — ordinary launch params:

```tsx
export default function MyViewer({ params }: AppProps) {
  const path = typeof params?.path === "string" ? params.path : "";
  const action = params?.action === "edit" ? "edit" : "open";
  const url = typeof params?.url === "string" ? params.url : ""; // if declared
  // …render it
}
```

`html-viewer` is the worked example: it declares `text/html`, `image/*`, `video/*`
and `audio/*` with `paramShape: { url: "raw", title: "basename", mime: true }` and
works its mode out from `params.mime` (`src/apps/html-viewer/mode.ts`): a native
`<img>`, `<video>` or `<audio>` on a neutral stage, else the sandboxed document
frame. (It does not declare `application/pdf`: Chrome refuses its PDF viewer inside
a sandboxed frame, and this frame has to stay sandboxed.)

The `url` is deliberately the **path-shaped** raw URL
(`/api/fs/raw/Documents/site/index.html`), not the query-shaped one. A browser
resolves a document's relative references against the directory of the URL it was
loaded from, and a query string has no directory: served as
`/api/fs/raw?path=…`, a page's `<link href="style.css">` resolved to
`/api/fs/style.css` and 404'd. Build such a URL with `rawUrlFor`.

**Installed (iframe)** — an iframe cannot be handed a props object, so the fields
ride on the frame's URL as `bos*`-prefixed query params (the same mechanism
`bosEvent*` uses), which never shadow params your app defines:

```js
const q = new URLSearchParams(window.location.search);
const path = q.get("bosFilePath");                 // "/Documents/report.html"
const action = q.get("bosFileAction") ?? "open";   // "open" | "edit"
const title = q.get("bosFileTitle");               // if you declared paramShape.title
```

An installed app is **never** given a `url`: its iframe `src` is always its own
`manifest.url`, so it fetches the bytes itself through `fs:read` — declare that
capability.

---

## An open that reaches a running app (`opensInRunningWindow`)

By default opening a file in an app launches a window for it. An app that is
already open, and would rather take the file in the window it has — the Agentic
Text Editor opens it as a new tab — says so in its manifest:

```json
{ "id": "agentic-text-editor", "opensInRunningWindow": true, "fileHandlers": [ … ] }
```

BOS then gives the open to the app's **most recently focused window** (window
z-order is focus order), brings it forward, and does not launch another. The same
goes for an event handed to its app. With no window open, or without the flag, it
launches exactly as before (`openIn`, `src/lib/open-client.ts`; the Files app and
the Event Viewer both go through it).

What the window receives is the launch contract's fields as an object — `{ path,
action, … }` for a file, `{ event: { id, type, seq }, handler }` for an event — and
it registers for them:

```js
// an installed (iframe) app
const off = window.__bos.onOpen((params) => openFile(params.path, params.action));
```

```tsx
// a built-in app
useOnOpen(windowId, (params) => { /* … */ });   // src/components/apps/useOnOpen.ts
```

- **Held until you register.** Opens are queued per window (`src/os/open-queue.ts`)
  and delivered in order, exactly once, as soon as the first callback registers —
  so a file handed to a window that is still loading is not lost. A reloading
  frame releases (`open:release`); opens then queue until the next page registers.
- **No capability.** Handing an app a path grants nothing: it still needs `fs:read`
  to read it. (`open:ready` / `open:release` are ungated broker methods.)
- **A flag that lies is reported.** If a window has loaded and 5 seconds later an open
  is still waiting because the app never registered, the open is dropped and an
  event `com.bos.associations.open.undelivered` appears in the Event Viewer (and the
  console names the app). Nothing is retried. The same when the window closes with
  opens waiting.

---

## Where the pieces live

| Path | What |
|---|---|
| `src/os/associations.ts` | Framework-free and client-safe: the key grammar, `declMatches`, `coversKey`, `chooseOpen`, `capableApps`, `buildLaunchParams`, `rawUrlFor`, the wire types |
| `src/lib/mime/` | `server-only`: the resolver over shared-mime-info (`database`, `magic`, `resolve`), and `content-type` |
| `src/lib/associations/` | `server-only`: `declarations` (the one reader), `registry` (derivation), `config` (the namespace and its validation), `open` (the answer for a file) |
| `src/app/api/associations/**`, `src/app/api/mime/route.ts` | Thin delegates |
| `src/lib/open-client.ts` | `launchFileIn`: the one client place that turns "this app, this file" into launch params |
| `src/apps/files/` | The consumer: Open on double-click, the "Open with" menu |
| `tools/migrate/086-app-associations.mjs` | Moves 036's `system/file-handlers.json` (and 034's event preferences) into the namespace, in canonical data and every clone |

The split is one question: *does it read the installed-app set, durable state or
the host's database?* Yes → `server-only`. No → the shared client-safe module,
because the client assembles the launch params (`launch` is the client OS store)
and cannot import a `server-only` file.
