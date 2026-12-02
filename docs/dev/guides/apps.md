# BOS App Guide

How to design and build a solid app in BrowserOS. This guide covers both **built-in apps** (compiled into the BOS bundle) and **installed apps** (sandboxed GitFS content), with an emphasis on architecture, separation of concerns, and user-facing quality.

Related reading: [Style guide](./style-guide.md) · [Features & components guide](./features-and-components.md) · [Design heuristics](../design-heuristics.md) · [Architecture overview](../architecture-overview.md) · [Installed apps reference](../apps/installed-apps.md) · [Built-in apps reference](../apps/built-in-apps.md).

---

## 1. What kind of app are you building?

### Built-in app

A first-class React component in `src/apps/<id>/`, compiled into the BOS bundle. Use this when the app needs tight OS integration, direct access to BOS APIs, or must ship with the OS itself.

Examples: Files, Settings, Build Studio, Assistant.

### Installed app

A standalone project or static site — the `app/` facet of an ITEM under `data/user-marketplaces/<m>/items/<id>/` (one of the user's own marketplaces, each a GitFS repo), installed by symlinking `data/system/<id>` to it and rendered in a sandboxed iframe at `/apps/<id>`. Use this for user-facing or third-party apps that should be versioned independently and installed without changing BOS source.

Examples: user-created tools, experimental UIs, content apps.

### Decision checklist

- Needs direct OS state, settings, or internal APIs? → **Built-in**.
- Should be installable/promotable without a BOS build? → **Installed**.
- Is the UI primarily a thin wrapper around a BOS subsystem? → **Built-in**.
- Is it a self-contained user tool with its own lifecycle? → **Installed**.

### Trust tiers, the SDK & sandbox (028)

Installed/iframe apps reach BOS ONLY through the **iframe SDK** — `window.__bos`,
served from `/api/iframe-sdk` and auto-injected into every app's HTML by the
`/apps/[...slug]` route. It is a promise-based wrapper over a `postMessage`
broker (`IframeApp.tsx`); a call succeeds only if BOS **granted** the app
that `AppCapability` (`fs:read`/`fs:write`/`settings:read`/`notify`/`window:title`/
`storage`/`services:read`/`assistant`/`plugin`/`voice` — the one list is `APP_CAPABILITIES` in
`src/os/types.ts`; never re-type it in a validator, which is how `storage` once
got silently revoked from every app that was granted anything else). The app's
`app.json` `capabilities` only ASKS: the user's own app is granted what it asks
at its install, a third-party app only what the user confirmed in the install's
consent dialog; after that, Settings → Apps grants and revokes
([installed apps](../apps/installed-apps.md)).
`window.__bos.storage.{get,set,remove,keys}` is a per-app KV
(`/api/app-storage`, namespaced by the app id the *parent* supplies — never the
iframe). The SDK also shims `localStorage`/`sessionStorage` over `storage`, but
ONLY when native storage is unavailable — i.e. touching it throws the
`SecurityError` an opaque-origin frame gets; it hydrates from the snapshot the
page route inlines, which it inlines only for an app granted `storage`. Same-origin apps keep native
storage, and any other storage error (quota, …) is logged to the app's console
and native storage is kept. The shim's write-through to `storage` is
fire-and-forget (the Storage API is synchronous); a write that fails — e.g.
`storage` not granted — is logged to the app's console with its cause.

**Opening a Settings page — `window.__bos.settings.open(link)` (068).** The one
call that needs **no capability**: it shows a BOS page and reads or changes
nothing (`UNGATED_METHODS` in `src/components/apps/capability-gate.ts`).

```js
await window.__bos.settings.open({ tab: "mcp" });                                  // Settings → MCP Servers
await window.__bos.settings.open({ tab: "assistant", item: "character-designer", section: "mcp" }); // an agent's MCP list
```

- `tab` is the tab's **config namespace** — the one id a tab has; the Agents
  tab is `"assistant"`. `section` and `item` exist only where the tab's schema
  declares them (`ConfigSchema.link`): Settings → Agents takes an agent id
  (exact, never its name) and one of `instructions`, `skills`, `tools`, `mcp`.
- The server judges the link first (`POST /api/config/link`): a page that does
  not exist is refused **by name** and nothing opens — `err.name ===
  "SettingsLinkRefusedError"`, e.g. `settings.open: no Settings tab "agents"
  (tabs: assistant, …)`. A refusal may tell the app that an agent id does not
  exist (C-7: ids are not secret).
- Settings opens — or, already open, comes forward — at that page; the section
  is scrolled into view and tinted with BOS's deep-link highlight until the user
  clicks it.
- On an older BOS the call is refused `Capability "settings:open" not granted`:
  name the page in text instead.

**Opening a window of itself — `window.__bos.window.open(req)` (069).** An app
opens a second BOS window of ITSELF — a real window, moved, resized, maximised,
pinned and closed like any other — and tells it what to show. No capability: it
opens only the app that asked (the parent's app id, never one the request names)
and shows nothing the app could not show in its own window.

```js
if (typeof window.__bos.window.open === "function") {               // 069 and later
  const { reused } = await window.__bos.window.open({
    key: "viewer",                                                   // 1–32 of a-z 0-9 -, letter or digit first
    params: { subject: "character:mara", picture: "sheet" },         // plain JSON, ≤ 16 KB: WHAT to show
    title: "Mara Lind — reference sheet",                            // needs "window:title"
    size: { width: 640, height: 470 },                               // a suggestion for a NEW window
  });
}

// In the window it opened — the same app, the same page:
window.__bos.window.key;                 // "viewer" — null in a window the user opened
window.__bos.window.params();            // the params as given last (a copy); null without a key
const off = window.__bos.window.onParams((params) => show(params)); // a reuse's new params
```

- **One window per key, reused.** A key already open is brought forward —
  un-minimised, in front, its size and place as the user left them — and its
  params REPLACED (never merged) and pushed to it as `onParams`, **without a
  reload** (`{ reused: true }`). A new key opens beside the asking window when
  the desktop has room for both (its right, else its left, tops aligned), else on
  BOS's cascade (kept on the desktop, clear of the Dock), at `size` (or the app's default) clamped to the desktop and to
  280 × 180. Any window of the app may ask, a keyed one included; asking for its
  own key reuses itself.
- **At most 4 keyed windows per app.** A fifth key is refused naming the keys
  open; windows the user opened never count.
- **Params are plain JSON** — strings, finite numbers, booleans, null, arrays,
  plain objects — of at most 16 KB as UTF-8 JSON. `undefined`, `NaN`, a `Date`,
  a `Map`, bytes (`ArrayBuffer`, typed arrays, `Blob`), a function or a cycle are
  refused, naming where: a window is told what to show and fetches it itself, so
  no file or image bytes cross into BOS this way.
- **Refusals** reject with `err.name === "WindowOpenRefusedError"` and the cause
  (`window.open: key "Viewer" is not a window key — …`, `… unknown option "appId"
  … — an app opens only windows of itself`, `… has 4 windows open by key …`). The
  SDK judges a request before posting it, with the same function the parent
  judges it with again (`parseWindowOpen`, `src/os/window-open.ts`). A `title`
  needs the `window:title` grant, as `setTitle` does — without it the gate refuses
  the call, `Capability "window:title" not granted`; a reuse with a title retitles
  the window.
- **What a keyed window knows lives in its frame's `window.name`.** BOS sets it
  when it creates the frame, so `key` and `params()` are there before the app's
  first script draws, and the SDK writes each newer set back into it — so a
  **reload of the frame starts with the latest params**. An app must not set
  `window.name`. A minimised window's frame is not kept (BOS unmounts a minimised
  window), so a reused minimised window starts afresh — with the latest params.
- **Lifetime**: a keyed window is a window of its own — closing the window that
  opened it does not close it; uninstalling the app closes every window of it.
  Windows do not survive a reload of BOS's page. The Dock brings forward the
  app's own (unkeyed) window, and opens the app when only keyed ones are open.
- On an older BOS `window.open` is absent; a call that reaches its broker anyway
  is refused `Capability "window:open" not granted`.

**Asking the user something in BOS's own UI — `window.__bos.surface.open(req)`.**
An app shows the user an [A2UI](https://a2ui.org) surface, rendered by BOS with
its own catalog and look, in a BOS window beside the app — and gets back what
the user submits. Built for the Workflows item's UI nodes (a step's work shown
for review, with a comment field per item), open to any app. No capability:
the window names the app that asked ("Workflow Manager — Review the beats",
"Asked by Workflow Manager"), and the app receives only what the user sends.

```js
const { operations } = await (await fetch("/api/a2ui", {                    // or build them yourself
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ mode: "generate", description: "each beat with a comment field and a Send button", data: { beats } }),
})).json();
try {
  const { values, context } = await window.__bos.surface.open({ key: "run-7-beats", title: "Review the beats", operations });
  // values: the surface's whole data model as the user left it, e.g. { beats, comments: { b2: "too slow" } }
} catch (err) {
  if (err.name === "SurfaceClosedError") { /* the user closed it unsent */ }
  if (err.name === "SurfaceReplacedError") { /* a later open() of the same key took it over */ }
}
```

- **One window per app and key** (the window-key rule above). Opening a key
  that is open brings it forward and binds the new call to it; the earlier call
  rejects `SurfaceReplacedError`. The same operations keep the user's input;
  different ones replace the surface.
- **It outlives the app's page.** When the app's window closes, is minimised or
  reloads, its pending calls are gone, but the surface stays with the user's
  input and says the app was closed; Send is refused until a window of the app
  calls `surface.open` with the same key again, which takes it over. A
  minimised surface window keeps its input too. The broker is
  `src/components/apps/surface-broker.ts`; the window is the hidden built-in app
  `src/apps/surface/`.
- **Refusals** reject `SurfaceOpenRefusedError`, judged in the SDK before
  posting and again in BOS by one function (`parseSurfaceOpen`,
  `src/os/surface-open.ts`): a bad key, an unknown option, a title over 200
  characters, operations that are not a non-empty array of plain-JSON objects,
  more than 256 KB of them, or no `createSurface`.
- **Sending.** A component with the action `{"event":{"name":"submit","context":{…}}}`
  sends; a surface without one gets a **Send** button in the window's footer,
  so it is never a dead end.
- **Links.** `{"event":{"name":"openUrl","context":{"url":…}}}` opens the URL in
  a new tab — only an absolute `http`/`https` one. Anything else (`javascript:`,
  `data:`, a BOS path) is refused naming it and logged (`openUrlRefusal`,
  `src/lib/a2ui/surface-actions.ts`): the tab is opened by BOS's own page, so a
  `javascript:` URL from an app's surface would run as BOS. UI Preview follows
  the same rule.
- **What the catalog renders** (`src/components/a2ui/catalog.tsx`, shared with
  UI Preview): `Text` in its body variant is markdown (BOS's chat renderer);
  `Image`/`Video`/`AudioPlayer` take a path in the user's files
  (`/Videos/shot-01.mp4`) as `url` — loaded through `/api/fs/raw`, which serves
  byte ranges so a video can be scrubbed — and a video keeps its own aspect ratio.
- **`/api/a2ui`'s `data`**: generate with `data` (a JSON object) and the
  surface's data model is set to it verbatim; the generating model is shown only
  its shape and binds to it, so long content reaches the user exactly as written.

`window.__bos` exists only inside a BOS window. The route inlines the SDK into
every serve of an app, but in a page opened in its own tab (the ServiceCard's
**Open App**) there is no parent frame to broker for, so the SDK installs
nothing — before, every call there was posted to the page itself and hung
forever. Such a page is same-origin only for an item of the user's own: branch
on `window.__bos` and reach BOS directly when it is absent. A **marketplace**
item's page is opaque-origin in a tab too — the route sends the sandbox as its
`Content-Security-Policy` — so there it can reach nothing of BOS's.

Per-app storage is **one JSON file per app** — `storage.json` in the item's own
data directory, `<canonical data>/app-data/<id>/` (057), so what an app saves
while a preview runs survives the preview's discarded clone. Every write also
goes to the legacy `<canonical data>/app-storage/<id>.json`, which older BOS
versions still read and write; a read loads both, and when they differ the later one wins wholly.
Every write is a read-modify-write of the whole namespace, so
`src/lib/apps/app-storage.ts` runs all of an app's operations on the
process-wide write queue (`enqueuePerKey`): two concurrent `set`s for different
keys would otherwise start from the same snapshot and the second would erase the
first — a key that was written, acknowledged, visible in the UI, and gone on the
next reload. Two processes (a base and a preview) are still not ordered against
each other. If you add a path that touches an app's namespace file, go through
that module.

> **Never `fetch()` a BOS API route directly from app code that might run
> `marketplace`-origin.** It works fine for `local`-origin (same-origin) apps
> but fails with an opaque, generic `NetworkError` under the opaque-origin
> sandbox — BOS's API routes intentionally have no CORS headers. Always go
> through `window.__bos` + a granted capability instead. See
> [Design heuristics](../design-heuristics.md#opaque-origin-sandboxed-apps-cant-fetch-bos-apis-directly)
> for the full story and the places a new capability touches.
>
> The same goes for **WebSockets**, with a nastier failure: an opaque-origin
> frame's own `new WebSocket(...)` *connects*, but without the user's session
> cookie — so it works on a dev box and is refused (401) behind Bastion. Use
> `window.__bos.services.connect(id)`, which the parent opens for you.

`assistant` is the one capability whose payload is a *stream*, so it works
differently from the rest: the parent frame owns the run's NDJSON connection and
pushes each event into the app as an unsolicited `__bos_event` message
(`window.__bos.assistant.onRunEvent`). It is **declaration-gated** — grantable
only if the app's own `app.json` asks for it. See
[the assistant broker](../assistant/assistant-broker.md).

`plugin` (057) lets an item's app talk to its **own** item's plugin:
`window.__bos.plugin.call(path, init?)` performs a request to
`/api/plugin/<this app's id>/<path>` from the parent frame (JSON or bytes; a path
that would resolve anywhere else is refused; a failure rejects with the plugin's own
message, a 404 named `NotFoundError`), and
`window.__bos.plugin.subscribe(cb)` delivers the events the plugin emits, in
order, with `gap` when some were missed, `reset` when BOS restarted, and `error`
when the subscription failed. It is declaration-gated
too; the one gating set is `DECLARATION_GATED_CAPABILITIES` in `src/os/types.ts`,
read by both the capabilities route and Settings → Apps. Granting it does not
switch the item's hook sets on or off — that is Settings → Hooks. See
[Item plugins](../plugins/item-plugins.md#8-the-apps-plugin-capability).

`voice` (061, declaration-gated) lets an app have its runs spoken
(`assistant.startRun({ speak: true })`), follow and stop its own speech, and switch
voice output; since 066 also `window.__bos.voice.listVoices(engine?)` (every
engine's voices — a clone's source path, `reference`, only for a clone this app made),
`getConversationVoice(id)` / `setConversationVoice(id, voice | null)` for its own
conversations, `createVoice({ engine, label, transcript, audio })` and
`deleteVoice(engine, id)` for a voice it cloned, and `preview(voice, text)` to let
the user hear a voice before choosing it (a sample of at most 300 characters, spoken
through the desktop speaker in turn, whether or not voice output is on — that switch
decides whether conversations are spoken — 066 FR-015). `speak({ conversationId,
messageId })` speaks again a reply already stored in one of the app's own conversations —
its text and cues, in the conversation's voice, as the user's Speak setting reads it, in
turn and whatever the switch says; it names a stored message, never text (061 FR-018). **Cloning needs file grants as
well** (066 C-8): `fs:read` to clone from a path in the VFS, and `fs:write` too when
the app hands over the recording's bytes, which BOS saves to that path first — the
gate asks for them exactly as an `fs:read`/`fs:write` call would (`capability-gate.ts`).
Since 070 the sample is streamed where the engine streams, and Settings → Voice's own
Preview is spoken the same way. `window.__bos.voice.currentParams(params, specs)` —
synchronous, no capability — gives a stored voice's params in today's form: a value
an engine accepts only in a parameter's **earlier form** (the `earlier` of a spec in
`listVoices`' `params`) mapped to today's, by BOS's own policy, so an app's picker
needs no copy of it (Role Play's card voices saved with a numeric higgs-tts speed).
See [voice mode](../features/voice-mode.md#a-voice-per-conversation-066).

Since 067, with `voice` alone: `getSettingsVoice()` — what Settings → Voice speaks
with, `{ engine, engineLabel, voice: { id, label } | null, cues, error? }` (and each
engine in `listVoices()` carries its `cues`, `[]` when a voice of it is taught none);
`record({ maxSeconds })` — **BOS** records a voice reference from the microphone in
its own page (the browser asks once, for BOS; the desktop shows *Recording for <your
app>* with a Stop while it does) and answers `{ audio: ArrayBuffer, mimeType:
"audio/wav", durationMs }` when it reaches `maxSeconds` (an integer 1–60) or is
stopped — clone it with `createVoice({ audio: { path, bytes: audio } })`, which then
needs the file grants; and `stopRecording()` — end it now, from the app's own Stop.

Since 066 FR-018, `transcribe(audio)` — what is said in a recording, by BOS's one
speech recognition (the STT server in Settings → Voice): `{ bytes, mimeType? }` (an
ArrayBuffer, typed array or Blob — what `record` answers) with `voice` alone, or
`{ path }`, a recording in Files that BOS reads for the app, which also needs
`fs:read`. It answers `{ text }`. With no STT URL it rejects with
`err.name === "SttNotConfiguredError"` — show nothing then; any other rejection is a
failure in its own words. It is absent on an older BOS: feature-detect it
(`typeof window.__bos.voice.transcribe === "function"`). Role Play fills its clone
dialog's transcript with it.

**Every `__bos` rejection keeps its error's name** (067): branch on `err.name`, not the
message — e.g. `MicrophoneRefusedError`, `MicrophoneUnavailableError`,
`RecordingBusyError`, `RecordingEmptyError`, `RecordingRequestError`,
`RecordingCancelledError`, `SttNotConfiguredError`:

```js
try {
  const { audio } = await window.__bos.voice.record({ maxSeconds: 30 });
  await window.__bos.voice.createVoice({ engine, label, transcript, audio: { path: "/Characters/Mira/voice.wav", bytes: audio } });
} catch (err) {
  if (err.name === "MicrophoneRefusedError") showHint("Allow the microphone for BOS in your browser.");
  else showError(err.message);
}
```

A run's events reach an app as they are: `turn_preparing` while a hook set prepares
the run, and `run_finished.failure` naming the set, hook and cause when a hook failed
it ([assistant broker](../assistant/assistant-broker.md#using-it-from-an-app)).

Provenance (`AppManifest.origin`) sets the sandbox:

| Tier | `origin` | Sandbox | BOS access |
|---|---|---|---|
| Built-in | (native) | n/a (React) | anything |
| Installed, local | `local` | same-origin | broker + every `/api` route directly, plugin routes included |
| Marketplace | `marketplace` | **opaque-origin** (no `allow-same-origin`) | broker only |

Marketplace apps are untrusted, so they run opaque-origin: the broker is their
only channel, and the `storage` shim backs their `localStorage`. The sandbox is
not only the iframe's attribute: every response that serves a marketplace item's
page or files — `/apps/<id>/…`, its plugin's routes (a plugin-served app's page
included) and its service's `configApp` page — carries
`Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`
(`itemPageHeaders`, `src/os/app-sandbox.ts`, the one list of tokens the frame
uses too). Opened any other way — Settings → Services "Open App", a typed URL —
it still gets an opaque origin, never BOS's (`tests/apps/app-page-sandbox.test.ts`). A same-origin
app keeps its full `/api` trust (057 FR-020a): it may call its plugin's routes
directly and needs no `plugin` grant to do so — the capability exists for the
opaque-origin apps that cannot.

---

## 2. Anatomy of an app

### Built-in

```
src/apps/<id>/
  manifest.ts   # AppManifest: id, name, icon, default size, singleton, order
  index.tsx     # default-export React component taking AppProps
```

No central registry to edit — `tools/gen-apps.mjs` discovers folders on `predev`/`prebuild`.

### Installed

```
apps/<id>/
  app.json      # id, name, icon?, entry?  (icon only when DECLARED — the desktop
                #  resolves it from the item's marketplace.json entry first;
                #  see ../apps/installed-apps.md)
  index.html    # static app
  # or
  src/main.tsx  # project app entry
  dist/         # built output
```

Installed apps are built with esbuild against BOS's own `node_modules`; there is no per-app `npm install`.

---

## 3. Design principles

### One app = one coherent surface

An app window should do one thing well. If you find yourself adding tabs for unrelated concerns, split the app or use Settings tabs / separate windows.

### Prefer OS primitives over custom chrome

- Use the existing window manager, title bar, and modal patterns.
- Don't draw your own window controls.
- Don't invent a second routing/navigation system inside an app unless the domain genuinely needs it.

### Keep app state close to the surface

- UI state belongs in the component or a lightweight hook.
- Cross-window or persistent state belongs in the OS store, a server-only store, or a config namespace.
- Never put business logic directly in event handlers; extract hooks/services.

### Text-selectable content

App content should be selectable. Only chrome (title bars, dock, etc.) uses `select-none`.

### Respect SSR/hydration

See [Design heuristics](../design-heuristics.md). All interactive components must be `"use client"`. Don't compute random IDs or timestamps during render; do it in `useEffect` or derive from stable props.

---

## 4. Layout & UI

See the [Style guide](./style-guide.md) for the exact Tailwind recipes. The two non-negotiables for an app shell:

```tsx
<div className="flex h-full flex-col">
  {/* header/toolbar: shrink-0 */}
  <div className="flex shrink-0 ...">...</div>
  {/* scroll body */}
  <div className="min-h-0 flex-1 overflow-auto ...">...</div>
</div>
```

`min-h-0` on the scroll region is required — without it, the flex child won't shrink and scrolling breaks.

---

## 5. State management

### Reading OS state

```tsx
const launch = useOSStore((s) => s.launch);
```

Always use selectors. Never pull the whole store into a component.

### Setting the window title

```tsx
const setTitle = useOSStore((s) => s.setTitle);
useEffect(() => {
  setTitle(windowId, title);
}, [title, setTitle, windowId]);
```

### Persistence

- **Client-only state** — Zustand or React state.
- **User settings / configuration** — add a `ConfigRegistration` in `src/lib/config/registry.ts`.
- **Domain data** — create a `server-only` store under `src/lib/...`, write atomically under `data/...`, expose an `/api/...` route, and call it with `fetch` from the client.

For installed apps, persistence is up to the app; it can call BOS APIs or store data in its own GitFS directory.

---

## 6. Exposing assistant tools

Apps can offer tools to the assistant through the two-tier system:

### Tier 1 — installed-app tools

Static tools declared by the app, permissioned per agent in **Settings → Agents → [agent] → Tools**. Grouped by app name.

- Declare the capability in the app's manifest or a static `agent-tools.ts`.
- Register it in the capabilities inventory.
- Implement the handler in the app or server.

Example use case: the Scheduler app exposes `scheduler_task_create` and `scheduler_task_list`.

### Tier 2 — runtime surface tools

Dynamic tools available only when the app's window is open. Registered via `registerAppSurfaceTools` in the app component. Dispatched to the correct window.

Example use case: the UI Preview app exposes `ui_preview_render` while its window is open.

See [Features & components guide](./features-and-components.md) for the registration mechanics.

---

## 7. Recipes

### Add a built-in app

1. `src/apps/<id>/manifest.ts` — export an `AppManifest`. Folder name must equal `id`.
2. `src/apps/<id>/index.tsx` — `"use client"`, default-export an `AppProps` component.
3. Run `npm run gen:apps` (or let `predev`/`prebuild` do it).
4. Add persistence/APIs if needed.
5. If the app exposes tools, register them in the capabilities inventory.

### Add an installed app

1. Author the app as a static folder or a TS/TSX project in a staging directory.
2. For a project app, ensure `entry` points to the main TSX file.
3. Install with `installItem` (the agent's `app_install`, `POST /api/apps`) or, for
   a project, `app_build` (`POST /api/apps/build`, which builds and installs).
4. Preview/promote via the feature branch's coupled marketplace worktree — the
   marketplace the branch's scope names (chosen when the branch is started; see
   [live version control](../self-modification/live-version-control.md#which-repositories-a-branch-couples--its-scope)).

---

## 8. Testing & quality

- `npx tsc --noEmit` must pass.
- `npm run lint` must pass.
- Verify the app shell scrolls correctly at small and large window sizes.
- Test that the app works when launched with `bos_app_launch` from the assistant.
- If the app exposes tools, test them from an agent run.

---

## 9. Common pitfalls

- **Missing `min-h-0`** on the scroll region → broken scrolling.
- **Client-only initial state** → hydration mismatch.
- **Grabbing the whole OS store** → unnecessary re-renders.
- **Adding a UI dependency** — BOS has no component library; inline Tailwind only.
- **Confusing installed vs built-in persistence models** — installed apps cannot write to BOS source stores directly.
- **Direct `fetch()` to a BOS API from app code** — works for `local`-origin apps, silently fails with a `NetworkError` for `marketplace`-origin (opaque-origin sandbox) apps. Use the `window.__bos` broker + a granted capability instead (see [Trust tiers](#trust-tiers-the-sdk--sandbox-028) above).
- **`new WebSocket(...)` to a service from app code** — connects without the user's session cookie from a `marketplace`-origin app, so it is refused behind Bastion while working on a dev box. Use `window.__bos.services.connect(id)`.
- **A multi-facet marketplace item (app + service, app + skill, etc.) getting a separate "Install" button per facet** — an item is installed as a whole; one click should install everything it offers (see `src/apps/marketplace/index.tsx`'s `installItem()`).
