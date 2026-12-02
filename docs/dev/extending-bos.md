# Extending BOS — recipes

Concrete, copy‑the‑pattern guides. Each links to the subsystem page for detail.
Always `npx tsc --noEmit` + `npm run lint` after, and update the relevant
`docs/usage` / `docs/dev` page (served by the Docs app) and `specs/` file.

---

## Add a built-in app

1. `src/apps/<id>/manifest.ts` — `export default` an `AppManifest` (folder name ==
   `id`; valid lucide `icon`; `singleton?`, `order?`).
2. `src/apps/<id>/index.tsx` — `"use client"`, default‑export an `AppProps`
   component. Keep content selectable.
3. `gen-apps.mjs` auto‑discovers it on `predev`/`prebuild` — no registry edit.
4. Persistence? Add a `server-only` store under `src/lib/...` (atomic writes under
   `data/…`) + an `/api/...` route; call via `fetch`.

→ [Apps guide](./guides/apps.md)

---

## Add a Settings tab (and an assistant config tool)

1. Add a `ConfigRegistration` to `REGISTRATIONS` (`src/lib/config/registry.ts`) with
   a `schema` (`namespace`, `title`, `order`, `fields`/`customComponent`) and
   `load`/`save` (simple cases: `patchNamespace`).
2. Custom UI → component in `src/components/apps/settings/` mapped in `CUSTOM_TABS`
   (`src/apps/settings/index.tsx`).
3. Mark secrets `secret: true`. Fields are auto‑exposed via `config_set`.
4. Deep-linkable (068)? Declare `link: { sections: […], item?: "agent" }` in the
   schema — `checkSettingsLink` then accepts those, and an app can open the tab
   there with `__bos.settings.open({ tab: <namespace>, section, item })`. The
   custom component receives the link as its `link` prop (`SettingsLinkRequest`,
   `src/os/settings-link.ts`) and honours it on every new `seq`; wrap the opened
   section in the deep-link tint (`DEEP_LINK_HIGHLIGHT`). A tab that declares no
   `link` opens, and has no sections or items. Settings → Agents is the worked
   example (`AgentsTab` → `AssistantTab` → `AgentDetails`).

→ [Configuration system](configuration/configuration-system.md)

---

## Add an assistant action (tool)

1. `useCopilotAction({ name, description, parameters, handler })` in the best
   `*Actions.tsx` (handler → `/api/...`).
2. Mirror it in `src/lib/agent/tool-manifest.ts` (Tools panel).

→ [Actions & tools](assistant/actions-and-tools.md)

---

## Add an API route

`src/app/api/<area>/route.ts`. Server‑only logic in `src/lib/...` (`import
"server-only"`). Persist under `data/…` with `writeFileAtomic`. Mask secrets in
responses. Stream with NDJSON if long‑running.

→ [API reference](api-reference.md)

---

## Add an event handler

**UI handler** (launched when the user clicks a matching event in the Event Viewer):

1. Add an `eventHandlers` entry to your app's `AppManifest` (built-in
   `manifest.ts` or installed `app.json`): `{ id, type, displayName, description?, icon? }`.
2. `type` must be under your own namespace (`com.bos.<appId>.*`) or a
   granted one (`AppManifest.eventNamespaces`).
3. Your app's window receives `params.event = { id, type, seq }` on launch —
   fetch `GET /api/events/:id` for the full payload if you need it.

**Headless handler** (invoked automatically on emission, from a background service):

1. At service startup, post `handler_declare` over your existing worker-IPC
   channel with `{ callId, handlerId, eventType, displayName, timeoutMs? }`.
2. On invocation (`event_dispatch`), process the event **idempotently** (at-
   least-once delivery), then ack over loopback HTTP:
   `POST http://127.0.0.1:$PORT/api/events/:id/ack` with `{ handlerId, callerId, callId, result? }`.

**To emit an event yourself:** `api.emit({ type, payload, source })` — same
API in-process, over `fetch("/api/events")`, or over loopback HTTP.

→ [Event & Notification System](events/events.md)

---

## Add a file handler ("Open with \<your app\>")

Make your app one of the choices when the user opens a file of a given type in
the Files app. **Manifest-only** — no core code change.

1. Add a `fileHandlers` entry to your `AppManifest` (built-in `manifest.ts` or
   installed `app.json`): `{ type, capabilities, label?, paramShape? }`.
   - `type` — a MIME type (`"text/html"`), a family (`"image/*"`) or an extension
     (`".ipynb"`). A file matches through its own type **or any type it is a kind
     of**, from the host's shared-mime-info database: `"text/plain"` handles
     markdown, Python and HTML alike.
   - `capabilities` — `["render"]`, `["edit"]`, or both. Only a render-capable
     app can be the user's choice for *Open* in Settings → Associations; an
     edit-only one is still listed under "Open with".
   - There is no `default`. The user chooses the default app in Settings →
     Associations; you only say what you can handle.
2. Implement the open-file launch contract — read the file the OS hands you:
   - **Built-in:** `params.path` + `params.action` (`"open"` | `"edit"`).
   - **Installed (iframe):** `bosFilePath` + `bosFileAction` off
     `window.location.search`; fetch the bytes with the SDK (needs the
     `fs:read` capability).
3. **Built-in render handlers only:** add `paramShape: { url: "raw" }` to also
   receive the file's raw-bytes URL as `params.url` (`title: "basename"` for
   `params.title`, `mime: true` for the resolved type as `params.mime`). An iframe
   app never gets a `url` — its `src` is always its own `manifest.url`.

`src/apps/html-viewer/manifest.ts` is the worked example: it declares the
document, image, video and audio families, and works its mode out from
`params.mime`.

→ [App associations & the launch contract](./apps/associations.md)

---

## Add a sub-agent / make one able to edit source

- `agent_create` (action — a new id only, and only what the creating agent's own
  lists permit) or a `DEFAULTS` entry in
  `src/lib/agent/subagents/store.ts`. Coding agents → `type:"claude"`.
- A local agent can be granted the repo‑scoped **read‑only** `DEV_TOOLS`
  (`bos_source_list`/`bos_source_read`/`bos_source_search`, `dev_git_status`) by
  listing those ids in its `tools` — never granted implicitly. Source *writes* are
  not a tool: only the Claude/OpenCode dev harness edits BOS source (via its native
  file tools, in a Supervisor worktree). `run_command` (sandboxed exec) is injected
  per delegated run when the agent lists it.

→ [Sub‑agents & delegation](assistant/sub-agents-and-delegation.md)

---

## Add server boot-time initialization logic

1. Put the logic directly in `src/instrumentation.ts`'s `register()` — **not**
   a bare new file that you assume Next.js will discover on its own.
2. Next only ever calls the `register()` exported from the file literally named
   `src/instrumentation.ts`, and a root-level `instrumentation.ts` silently
   displaces it. Do not create either a sibling boot file or a root one; both
   have already killed this boot sequence once each. The whole body is gated on
   `process.env.NEXT_RUNTIME === "nodejs"`.
3. **Verify it actually ran** — check the logs for output your code produces,
   or check that a file/directory it's supposed to create/read exists on
   disk. Don't stop at "the code compiles and looks wired up": an entire
   boot sequence (service seeding, registry init, scheduler start) silently
   never ran for a while despite looking correct, because the previous
   `instrumentation.ts` was a no-op stub.

→ [Design heuristics](design-heuristics.md)

---

## Run a command from server code

1. Import from `@/lib/process`, never `child_process` (lint refuses it in
   `src/`):
   - **`execFile(file, args, options)`**: run to completion and get
     `{ stdout, stderr }`. It is Node's `execFile`, so the options and every
     property of a failure (`code`, `killed`, `signal`, `stdout`, `stderr`) are
     Node's.
   - **`start(file, args, options)`**: a streaming `ChildHandle` (`stdout`,
     `stderr`, `stdin`, `kill`, `'spawn'`/`'exit'`/`'close'`/`'error'` in
     Node's order), for output read as it is written.
   - **`runOnServerExit(key, file, args)`** / `cancelRunOnServerExit(key)`: a
     cleanup the helper runs when the server goes away, however it goes (how
     `run_command` removes its containers).
   - An MCP stdio server: `connectMcpClient`, which uses
     `BosStdioClientTransport`, never the SDK's `StdioClientTransport`.
2. Handle one extra failure: `ProcessHelperError` (`code === "ERR_PROCESS_HELPER"`),
   meaning the helper itself failed. There is no retry, and the next call gets a
   new helper. Report it as what it is, not as "the command is not installed".
3. A spawn is cheap through the helper (~1–4 ms), but it is not free. Read a
   file git keeps (`src/lib/gitfs/refs.ts`) before asking git.

→ [Design heuristics](design-heuristics.md) · [Architecture: process helper](architecture-overview.md)

---

## Add a service (background daemon)

1. `<item-id>/services/service.json` — manifest (`id` must equal the folder
   name, `entry` relative to `services/`) + `<item-id>/services/<entry>` — a
   worker script. Guard every top‑level `parentPort` use with
   `if (parentPort) { ... }` — the entry is also `import()`ed from the main
   thread at start time (CH‑011).
2. `<item-id>/config/` (required, may be empty) — default config file(s).
   Optional `app/` (bundled iframe UI), `spec/`, `doc/`.
3. Place it directly under `items/<id>/` of one of the user's own marketplaces,
   `dataDir()/user-marketplaces/<m>/` — GitFS repos (the same concept as
   `user-specs/`; BOS never seeds or deletes from them) — or install it via a
   marketplace item's `services.entrypoint`.
   Installing creates symlinks under `dataDir()/system/` — it does not copy
   or otherwise modify the item's source.
4. It shows up in Settings → Services automatically once installed;
   no registry edit needed.
5. If the item bundles its own `app/` and that app needs to reach BOS APIs
   (e.g. to read its own service's bound port), it must go through the
   `window.__bos` broker + a granted `AppCapability` once installed as a real
   app — a direct `fetch()` breaks under the `marketplace`-origin sandbox. See
   [Apps guide](guides/apps.md#trust-tiers-the-sdk--sandbox-028).
6. **Start the service through the real API (`npm run dev`) and confirm it
   reaches `"running"`** — the unit test suite runs in plain Node and won't
   catch a Turbopack-only failure like a bundler intercepting `new
   Worker(...)`. Green tests alone are not sufficient here.

→ [Service Daemons](apps/services.md)

---

## Add a hook-based plugin (agent-run pipeline)

There are two ways in, and both end in the one plugin registry.

**Built into BOS** (part of BOS core):

1. Implement `PluginDefinition` (`src/lib/plugins/types.ts`) — a manifest plus
   whichever `BosPluginHooks` you need (`composeSystemPrompt`/
   `injectContext`/`extendSystemPrompt`/`beforeToolCall`/`afterToolCall`/
   `afterRun`/`onRunFinished`/`onError`). `composeSystemPrompt` is a **provider** — only
   one set may declare it per scope, and its failure fails the turn
   ([plugin pipeline](plugins/plugin-pipeline.md)).
   Leave `scope` out to apply to BOS-owned chat runs only (`DEFAULT_HOOK_SCOPE`);
   declare `scope: { owners, runKinds, reason? }` for anything else.
2. Register it: built-ins do this via a tiny `init.ts` that calls
   `registerPlugin(def)` at import time (see `src/plugins/compaction/init.ts`).
   Import that `init` module from `src/plugins/builtins.ts` and add its id to
   `BUILTIN_PLUGIN_IDS` (`src/plugins/builtin-ids.ts`) — the one list the boot step
   and both routes use, and from which it is switched on the first time it is seen.
3. It appears in Settings → Hooks automatically (toggle, reorder, configure).

**From an installed item** (a marketplace item or the user's own):

1. Give the item a `plugin/` facet: `plugin/bos-plugin.json` with `id` equal to the
   item's id, and an entry exporting a factory, `module.exports = (sdk) => ({ activate, deactivate })`.
2. In the factory or `activate()`, call
   `sdk.registerHooks({ id, name?, description?, scope?, hooks })`. `scope` uses
   `"self"` for the item's own conversations, `"bos"` for BOS's, or `"any"`, and
   names its run kinds; none means BOS-owned chat runs only.
3. Install the item. Its sets become plugins `<itemId>:<setId>`, switched on after
   the built-ins, listed in Settings → Hooks as `<item> · <name>`, and released
   when the item is uninstalled or reloaded. An item from a marketplace other
   than the user's own installs its plugin only with the user's consent.

→ [Plugin pipeline](plugins/plugin-pipeline.md) · [Item plugins](plugins/item-plugins.md)

---

## Add a skill (seed)

Add to the seed list in `src/lib/agent/skills/store.ts` (or create at runtime via
`skill_save`). Frontmatter `name/description/whenToUse`; body = the procedure;
optional `references/` and `scripts/` — an agent writes those bundled files with
`skill_write_file` (whole file) or `skill_patch` with `file` (find/replace).

→ [Self‑improvement](self-improvement/self-improvement.md)

---

## Modify a BOS feature (the agent path)

Delegate to the `developer` (Claude) agent — never the local model, never via the
VFS. It works on a feature branch (`startFeatureBranch`), edits under `src/`,
typechecks, stages. Under the Supervisor the change is built as a **preview** (the
feature branch in its own worktree, alongside the running **base**) that the user
previews then promotes or stops.

→ [Modifying BOS](../usage/building-and-modifying/modifying-bos.md) ·
[Live version control](self-modification/live-version-control.md)

---

## Build an app or service for the user (the agent path)

`app_install`/`app_build` install a full marketplace ITEM, not just an app — an
item may bundle an `app/` facet, a `services/` facet, or both together.

- **Static (app only):** delegate (`contentOnly:true`) → one `index.html` →
  `app_install({ name, html })`.
- **Project (app and/or service):** delegate (`contentOnly:true`) to write a
  staging directory whose root IS the item root — `app/` (e.g.
  `app/src/main.tsx`), `services/` (`service.json` + entry script), `config/`
  as needed — then `app_build({ name, dir, entry? })` (`/api/apps/build`):
  bundles the app facet's entry with esbuild if present, installs the whole
  item behind one symlink, and validates/registers/auto-starts a `services/`
  facet the same way a Marketplace-triggered service install does. A
  services-only item (no `app/` at all) is a fully valid build.

→ [Installed apps](./apps/installed-apps.md) · [Service Daemons](./apps/services.md)
