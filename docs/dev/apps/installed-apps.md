# Installed apps (the `app/` facet of an Item)

An **Item** is the unit of installation (user-specs/002-service-daemons): a
self-contained folder that may bundle any mix of `app/` (UI), `services/`,
`plugin/` (server code BOS loads in-process — [Item plugins](../plugins/item-plugins.md)),
`method/`, `config/`, `spec/`, `docs/`. (There is no `hooks/` facet: an item's run
hooks are registered by its `plugin/`, 057.) There is **one** install mechanism for
every item shape: the item lives wherever its source keeps it — one of the user's
own marketplaces, `dataDir()/user-marketplaces/<m>/items/<id>/` (071), or a
registered marketplace's clone, `dataDir()/marketplace/<m>/items/<id>/` — and installing creates **one** symlink, `dataDir()/system/<id>` → the item
(`installItemLink`, `src/system/marketplace/install/symlinkManager.ts`; 035). It
copies nothing — beyond the agents it brings, which the bundled-asset seeder
copies into `data/agents/` and the uninstall removes again; the item's facets are
found through that link by the shared scanner `src/system/items/installed.ts`
(its facet reader is `readItemFacets`). An "installed app" is simply an item
linked at `dataDir()/system/<id>` that carries an `app/` facet; it renders as a
sandboxed **iframe** at `/apps/<id>`.

There is no separate apps repo and no `appsDir()`/`BOS_APPS_DIR` anymore.

---

## Where they live

- Content: `<item>/app/` — part of the item. For the user's own items that is
  `dataDir()/user-marketplaces/<m>/items/<id>/app/`, versioned in that
  marketplace's GitFS repo (`src/lib/gitfs/store.ts`: `commitAll`); for an item
  from a registered marketplace it is that marketplace's read-only clone.
- **Provenance is derived from where the link resolves, never stored**
  (`deriveItemOrigin`, `src/system/items/installed.ts`). A link into
  `user-marketplaces/<m>/` — in this process's data root **or** in canonical data,
  since a preview's clone keeps base's absolute links for every marketplace the
  branch does not couple — is the user's own: `origin: "local"`,
  `marketplaceId: m`. A link into `marketplace/<m>/` is `origin: "marketplace"`,
  `marketplaceId: m`. Anything else is treated as untrusted (`origin:
  "marketplace"`, no id). **Every one of the user's marketplaces is trusted** —
  its plugins and services need no consent, its apps get the same-origin
  sandbox — and none is special.
- **An item id names one item across all the user's marketplaces.** `installItem`
  refuses an id that already lives in another of them, naming where, so an
  existing item's marketplace is always a lookup (`marketplaceOfItem`,
  `src/lib/marketplace/writable.ts`), never a parameter.
- **Updating is moving that repository.** The item is a link into it, so a
  marketplace sync, a Pull or Adopt of one of the user's marketplaces in Settings → Repositories, or
  a merge by the reconciliation pipeline updates it in place — each through the
  one item update (`updateHostedItems`, `src/system/items/update.ts`): consent
  for changed server code first, then the changed items' bundled agents
  re-seeded and every hosted plugin reloaded, at once. See
  [Item plugins §9](../plugins/item-plugins.md#9-consent-for-server-code).
- Install marker: the `dataDir()/system/<id>` item symlink. Installed =
  symlink exists; uninstalled = symlink removed. Uninstall is final — there is
  no restore (see [Uninstall](#uninstall-one-function-one-dialog) below).
- **No central registry.** The desktop and Settings → Apps both list the
  **installed items** from the shared scan (`listInstalledItems`) and keep the
  ones with an `app` facet. Metadata lives in an optional `app/app.json`
  (`name, icon?, createdAt, entry?, capabilities?, origin?, marketplaceId?`),
  read by the one reader `readAppManifest`; items without one (e.g. a service
  item that ships a UI) fall back to their `services/service.json` name.
- **A damaged manifest is never "metadata-less"** (055). A malformed
  `app/app.json` (or the `services/service.json` a name falls back to) is
  logged under `apps.store` with its cause and that item is **left out of the
  listings** — the others still list. The capabilities route fails naming the
  file instead of reading "declares nothing", a marketplace install of such an
  item is refused before anything is linked. Uninstalling an item whose
  `app.json` is damaged completes with no warning: the one uninstall does not
  read it (`tests/apps/apps-store-errors.test.ts`).
- **The icon is resolved from the item's CATALOG entry first** —
  `marketplace.json` → `items[].app.icon` in the marketplace the item came from
  (`user-marketplaces/<m>/marketplace.json` for the user's own), then `app/app.json`'s icon,
  then `pickIcon(name)`. That catalog entry is the record the install path
  applies (`installItemApp({ icon: item.app.icon })`) and an install persists
  nothing (035 FR-001/FR-009), so it must also be the record a RESTART resolves
  from. Reading `app.json` alone is how a marketplace item's icon used to be
  correct until the next boot and then revert to `Puzzle`.

---

## The `docs/` facet

An item ships its own documentation, in the **same two-audience shape as BOS's
own `docs/`**, each audience namespaced by one folder named after the item:

```
<item>/docs/
├── assets/…            # screenshots the pages embed
├── usage/<Name>/…      # end-user pages
└── dev/<Name>/…        # developer/agent pages
```

`readItemFacets()` reports it as the `docs` facet, and `src/lib/docs/store.ts`
**overlays** every installed item's `docs/usage` and `docs/dev` onto BOS's own
two trees at read time — so `/api/docs` and the Docs app show an item's pages
alongside BOS's, with no build step and nothing written outside the item.

The same overlay covers the **images** those pages embed: `src/lib/docs/roots.ts`
resolves one ordered list of docs roots (BOS's own first, then each item's
`<item>/docs/`), and both the page tree and `/api/docs/asset/[...path]` are
built from it — so an item's `docs/assets/x.png` is served, while a name BOS
already uses resolves to BOS's file. Reference it from an item page the same way
BOS's own pages do, relative to the page.

Rules that fall out of that:

- **Namespace by one folder, always.** Loose `.md` files directly under an
  item's `docs/usage/` land at the root of the shared tree and read as BOS
  pages. Name the folder after the item as a user sees it (`Workflows`, not
  `workflows` or `workflow-manager`) — it is a UI label.
- **BOS's own docs win a path collision**, and among items the lowest id wins,
  so an item can extend the tree but never shadow a BOS page. That's a
  tie-break, not a feature to design around — the per-item folder makes
  collisions impossible in practice.
- **No symlink into `docs/`.** Installed state is ONE symlink at `system/<id>`
  (035-install-by-symlink); a second artifact planted in the git-tracked source
  tree would dirty every worktree, be absent from feature-branch worktrees that
  didn't create it, and outlive an uninstall that only removes the one link.
  Pre-035 there was exactly such a symlink (`docs/external-docs/<id>`) with no
  reader at all — the overlay is what that link was missing.
- **The `/Docs` VFS mount is BOS source only.** It is branch-coupled and
  writable (writes ride a `bos/*` branch), which an item's read-only docs are
  not — so `file_read /Docs/usage/...` sees BOS's pages, not an item's. Item
  docs are authored in the item, by rebuilding it.
- **When a feature moves out of BOS core into an item, delete its `docs/`
  pages in the same change.** Two copies is the failure mode.

---

## Store & lifecycle (`src/lib/apps/store.ts`)

- `installItem({ name, icon?, files, entry? }, { draft? })` — the assistant's
  path: installs a full ITEM, not just an app. `files` keys are ITEM-ROOT-relative
  (`app/index.html`, `services/service.json`, `config/...`) — writes them under
  `<marketplace>/items/<id>/` of the marketplace `itemWriteTarget` picks (below), optionally builds the app facet's entry, writes
  `app/app.json` if an app facet is present — merging its own fields (`id`,
  `name`, `createdAt`, and the `icon`/`entry`/`capabilities` it was given) INTO
  the item's own `app.json` — the one the rebuild sends, else the one already
  on disk — so what the author declared there (`fileHandlers`, `eventHandlers`,
  `emits`, `opensInRunningWindow`, `eventNamespaces`, a plugin-served `appUrl`)
  and its `createdAt` survive, and refusing a damaged or invalid one (a bad
  declaration is named by file and field; the removed `default` flag too) before
  anything is written — commits to that marketplace's repo,
  creates the ONE `system/<id>` symlink, and — if a `services/service.json`
  facet is present — validates/registers/auto-starts it the same way a
  Marketplace-triggered service install does. If a `plugin/bos-plugin.json`
  is present, its `id` must be the item's id — checked from the input files
  before anything is written — and, on an install into this process's live
  root, the plugin is loaded (a fresh install whose plugin fails to load has its
  link removed and rejects; an update reloads it with `reloadItemPlugin`, and a
  failure is recorded on the still-installed item). At least one recognized
  facet (`app/`, `services/service.json`, `plugin/bos-plugin.json`, `spec/`, or
  an `entry`) is required; a services-only item (no `app/` at all) is
  valid. **Which marketplace, and which data root**, is one function,
  `itemWriteTarget(id, branch?, expected?)` (`src/lib/devharness/branch-data-root.ts`):
  on a branch, the marketplace its scope names (`marketplaceId`) — refused if the
  branch is not a `marketplace-item` branch, if the item already lives in another
  marketplace, or if that marketplace is not mounted for the branch; off a branch,
  where the item already lives, else the only marketplace there is, else refused
  listing them (nothing guesses). `draft:true` requires an active feature branch and lands the content on
  it: the data root is the one `branchDataRoot()` resolves — the branch's data clone when run
  from BASE, this process's own root inside a preview (already that clone) or
  with no Supervisor. Item files, the install symlink, seeded config and bundled
  assets all derive from that one root, so an install can't half-land. A service
  facet is validated but NOT started, and a plugin NOT loaded, for a branch
  install: the branch's preview starts and loads them on boot. You therefore stay on BASE for the whole job and switch to
  the Preview only to test — see
  [Live version control](../self-modification/live-version-control.md).
- `installItemApp(id, meta?)` — the marketplace path: the item is already linked
  at `system/<id>`, wherever it lives. Writes NOTHING and creates no symlink
  (035 FR-001/FR-009) — it only returns the manifest to register, with
  provenance derived from the link (remote marketplace installs get
  `origin:"marketplace"` → opaque-origin sandbox; local items are the user's own
  → same-origin). Everything it reports has to be re-derivable on the next boot;
  see the icon-resolution order above.
- **The Marketplace install** (`installMarketplaceItem`,
  `src/lib/marketplace/client.ts`) reads the item's facets with the same
  `readItemFacets` boot uses, so install and boot agree. A catalog entry with
  only a `serverPlugin` (or `integration` / `voiceEngine`) key is installable — a
  plugin-only item. An item from a marketplace other than the user's own that
  ships a plugin, a service or a method with executable `tools` needs the user's consent first: the install
  answers 409 `plugin-consent-required` before anything is linked, and the
  Marketplace's consent dialog sends back `trust: true` and the commit in the question
  ([Item plugins §9](../plugins/item-plugins.md#9-consent-for-server-code)).
  Installing an already-installed item again is an update: its plugin is
  reloaded.
- **The install decides an app's grants, once** (035; `planInstallGrants` /
  `applyInstallGrants`, `src/system/items/capabilities.ts`). What `app.json`
  lists under `capabilities` is what the app *asks* for. The user's own app is
  granted it at its install — `installItem` and `installMarketplaceItem` alike.
  An app from any other marketplace starts with **none**: what it asks for rides
  on the same 409 `plugin-consent-required` question (`capabilities`, beside
  `ships` and `uses`) — asked even when the item ships no server code (`ships:
  []`) — and **Trust and install** grants it. A fresh install always decides (a
  grants file already there is a previous install's); an update decides only for
  an app with no grants file yet, and otherwise keeps the user's. A read never
  writes a grant: it once did (the "pre-035 migration" in `resolveCapabilities`),
  which granted every installed app whatever it declared, declaration-gated
  capabilities included, the first time BOS listed it
  (`tests/apps/install-grants.test.ts`). An app whose marketplace later adds
  capabilities to its `app.json` (a sync) is granted none of them; the user can
  in Settings → Apps.
- `deleteAuthoredItem(id)` — deletes `items/<id>/` from the marketplace it lives in and commits: the
  purge's own step, run by `purgeItem` after the uninstall (below).
- `listInstalledManifests()` → apps discovered from the shared installed-item
  scan (`src/system/items/installed.ts`), filtered to items with an `app`
  facet (dangling symlinks, e.g. after a discarded draft, are skipped), as
  iframe `AppManifest`s (SSR-seeded by `src/app/page.tsx`).
- `pickIcon(name, spec)` auto-selects a lucide icon by keyword (default
  `Puzzle`). It is a READ-TIME fallback only: a guessed icon is never written to
  `app.json`, because a persisted guess is indistinguishable from a declaration
  and permanently shadows the catalog entry. `installItem`/`/api/apps`/
  `/api/apps/build` persist an icon only when the caller declared one — and an
  explicitly declared icon is also merged into the local catalog entry
  (`setLocalItemAppIcon`, one field, existing entries only — 034 FR-003), so
  rebuilding an item can still change its icon.

API: `/api/apps` (GET list, POST install via `installItem`, DELETE
`?id=…[&purge=1][&deleteData=1]` → `{ apps, warnings, keptAgents }` — no restore
endpoint), `/api/apps/build` (POST — build & install a staged item project), and
`/api/marketplace` `op:"install-item"` (installs every facet of an
already-authored item — app, service and/or plugin — in one call).

### Uninstall: one function, one dialog

Every uninstall — Settings → Apps' app rows and plugin rows, the Marketplace, the
agent's `app_uninstall` — is `uninstallItem(id, { deleteData? })`
(`src/system/items/uninstall.ts`, 057 FR-005c). It works from the facets actually
installed and, in order: unregisters the method pack, unloads the plugin (its
routes, engines, integrations and hook sets — everything in its ledger) and drops
its event ring, stops and unregisters the service, revokes the item's consent and
removes its app's grants (`system/config/<id>/capabilities.json` — the rest of
that folder is the user's settings, which stay),
removes the link together with its skill links and every agent copy the user did
not edit, and — only with `deleteData` — deletes `app-data/<id>/` and the legacy
`app-storage/<id>.json`. Files are kept on disk (a `local`-origin item's content is
never destroyed), and it is **final** — reinstalling is a Marketplace action.
`purgeItem(id)` uninstalls the user's own item the same way and then deletes its
folder (`deleteAuthoredItem`); a marketplace-sourced item has nothing to purge
(remove the marketplace instead).

It returns `{ warnings, keptAgents }`. A step that fails without stopping the
uninstall — a `deactivate()` that throws, a service that would not stop
(`<id>: stopping its service failed: …`), data that could not be deleted — is
logged and comes back as a warning, which every caller shows; `keptAgents` are
the item's agents the user edited, which it left in place.

The confirmation is `src/components/apps/UninstallItemDialog.tsx`, used by every
Uninstall button. It lists what goes from the item's installed facets
(`GET /api/items`, which also reports `hasData` and the number of agents the item
brought), offers **Also delete <name>'s data** — off by default, shown only when
the item has data — and keeps a failure in the dialog with its cause. See
[Item plugins §13](../plugins/item-plugins.md#13-one-uninstall).

---

## App shapes

- **Static app** — `app/` with `index.html` (+ assets), served as-is.
- **Project app** — a multi-file TS/TSX project bundled at install time.
  `app.json` carries `entry` (e.g. `src/main.tsx`).

### Build (`src/lib/apps/build.ts`)

- `buildAppDir(appDir, entry, name)` — **esbuild** bundles `<appDir>/<entry>` into
  `<appDir>/dist/{bundle.js, bundle.css?}` and generates a `dist/index.html` shell
  (`<div id="root">` + the bundle). A path-escape guard keeps `entry` inside the app
  dir; a build error throws so a broken app never silently installs.
- **Deps are "provided", not per-app installed.** esbuild resolves bare imports
  (`react`, …) against **BOS's own `node_modules`** via `nodePaths`. There is **no
  per-app `npm install`** (and thus no install-script surface). `format:"iife"`,
  `jsx:"automatic"`, `minify`, assets as data URLs.
- `readProjectDir(dir)` reads an agent-authored staging dir — **only one inside a
  developer run's workspace**, `dataDir()/harness/content/<runId>/`
  (`src/lib/agent/subagents/content-workspace.ts`), judged by `realpath` so neither
  `..` nor a link can lead out of it; anything else is refused naming that
  workspace. It used to read any absolute path, so any directory the BOS process
  could read could be installed as an item, committed and pushed. It reads into `{ relPath:
  content }`, where content is a `string` for UTF-8 text and a `Uint8Array` for
  anything else (images, fonts, …) — installed byte-for-byte. It skips only
  `node_modules`/`.git`/`dist`; nothing else is dropped silently. A symlink or
  other non-regular entry is refused, and the item limits
  (`ITEM_LIMITS`, `src/lib/apps/item-files.ts`: 500 files, 4 MiB per file,
  32 MiB in total) are enforced **before** reading, with an error naming the
  file or the total. `installItem` enforces the same limits for every caller.

---

## Serving (`src/app/apps/[...slug]/route.ts`)

- Reads through the `dataDir()/system/<id>` item symlink. If `dist/index.html`
  exists → serve from `dist/` (built output); else serve the app dir (static).
  **Project source is never served.**
- A **path-escape jail** resolves the target under the chosen root (load-bearing —
  it reads the filesystem directly), plus an id-format guard. The jail is lexical,
  so every file it reads — the page, and the `bundle.css`/`bundle.js` it inlines —
  is also judged by its **real** path: one whose symbolic links lead outside the
  item is answered **403** (`Refused /apps/<id>/<path>: … leads outside the item`)
  and logged, never served. A link that stays inside the item is served.
- HTML gets a `<base href="/apps/<id>/">`, the inlined BOS SDK, the app's
  persisted storage snapshot — **only when the app is granted `storage`**; the
  page never hands an app what the broker would refuse it — and inlined
  `bundle.css`/`bundle.js` injected (no sub-resource requests — required for
  opaque-origin sandboxed iframes).
- Every response for a **marketplace** item carries
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`
  (`itemPageHeaders`, `src/os/app-sandbox.ts`), so its page has an opaque origin
  however it is opened — not only inside BOS's sandboxed iframe. The user's own
  items get no such header and stay same-origin.
- Service items that bundle a UI are opened the same way (Settings → Services
  "Open App" opens `/apps/<id>/` — sandboxed by that header for a marketplace
  item, so there its SDK reaches nothing).

### More than one window of an app (069)

An installed app may open a window of **itself**, keyed and reused —
`__bos.window.open({ key, params?, title?, size? })`; the window reads its key and
params with `__bos.window.key` / `__bos.window.params()` and hears new ones with
`__bos.window.onParams`. Every window of an app is served the same `/apps/<id>/`;
what differs is the window's launch state, carried in the frame's `window.name`,
never in its URL. The SDK reference — the key rule, the limits, the refusals and
feature detection — is in the [Apps guide](../guides/apps.md#trust-tiers-the-sdk--sandbox-028).

### Being handed a file while running (086)

An app whose `app.json` sets `"opensInRunningWindow": true` is given a file or
event in the window it already has open — `window.__bos.onOpen(cb)` — instead of
a second window. The first `onOpen` tells BOS the page can take opens; whatever
waited is delivered, in order, then each later open. An app that sets the flag and
never registers is reported. Details, and the built-in `useOnOpen` hook:
[App associations](./associations.md#an-open-that-reaches-a-running-app-opensinrunningwindow).

---

## Authoring flow (the assistant)

There is **no "Dev Studio" app**; apps (and services) are created via the
Developer sub-agent + install:

- **Simple/static app:** delegate to `developer` with `contentOnly:true` to produce
  one self-contained `index.html`, then `installItem({ name, files:{ "app/index.html": … }
  })` (`app_install` wraps this).
- **Project (app and/or service):** delegate (`contentOnly:true`) to **write** a
  staging directory whose root IS the item root — `app/` (e.g. `app/src/main.tsx`),
  `services/` (`service.json` + entry script), `config/` as needed — then call
  `app_build` (`/api/apps/build` → `readProjectDir` → `installItem({ files, entry? },
  { draft:true })`). Omit `entry` for a services-only item.

`app_build` and `app_list` are **server** tools (`src/lib/assistant/tools/server/apps.ts`,
071), so a headless run — self-heal — can deliver an app; `app_build`'s logic is
`buildItemFromDir` (`src/lib/apps/build-item.ts`), the one implementation behind
both the tool and `POST /api/apps/build`. It always needs the conversation's
active feature branch, and lands in the marketplace that branch is tied to. In
standalone dev a freshly built app appears in the dock after a reload.
`app_list` returns each installed app with its `marketplace`, plus the user's
marketplaces (`id`, `name`) — where a new app can go and what `app_move` can move
one to.

`contentOnly:true` keeps it a **content** operation (no BOS-code preview worktree)
— see [Sub-agents](../assistant/sub-agents-and-delegation.md). Preview / promote /
discard for apps is the feature branch's coupled **marketplace** worktree — the
one marketplace its scope names — promoted and discarded together with the
branch's code (no extra port) — see
[Live version control](../self-modification/live-version-control.md).

---

## Moving an item to another of your marketplaces (071)

`moveItem(itemId, to)` (`src/system/items/move.ts`) is the **one** lifecycle
operation that changes an item's marketplace, beside uninstall and purge. Its
callers: `POST /api/items/move { itemId, to }` (and `GET ?itemId=&to=`, which says
what the move would do, or why it would be refused, changing nothing), the
Marketplace app's **Move to…** (`MoveItemDialog.tsx`, offered only when the user
has more than one marketplace of their own), and the agent's `app_move` — a
frontend tool whose card (`MoveItemCard`, `ElicitationCards.tsx`) shows from, to
and whether a push follows, and does nothing until the user presses Move. It is
not offered to a headless run.

It runs **directly on the live repositories** — no feature branch, preview or
promote: the one documented exception to "everything lands on a feature branch",
because a move changes no code. The steps, each recorded in the result:

| Step | Does |
|---|---|
| `check` | refuses, changing nothing (400): not one of the user's items; target unknown or the same; target already has `items/<id>`; a feature branch scoped to the item is open |
| `uninstall` | `uninstallItem(id)` if installed — its data is kept, and its app's grants are read first (a damaged grants file stops the move here) |
| `copy` | `items/<id>` byte for byte (`dist/`, dot-files) + its `marketplace.json` entry carried verbatim |
| `commit-target` | one commit touching only `items/<id>` and `marketplace.json` |
| `remove-source` | deletes the source folder and prunes its catalog entry |
| `commit-source` | the same scoped commit in the source |
| `install` | reinstalls from the target, if it was installed, and writes back the grants the user had — the uninstall removed them and the install would grant what the app declares, but a move is not a reinstall the user asked for |
| `relink-clones` | the Supervisor rewrites the data clones' links (`POST /__supervisor/items/relink`); skipped without one |
| `push` | each repository pushed to its auto-push remotes, if it has any |

A failing step stops the move (500) with every step's outcome and `state`
(`inSource`, `inTarget`, `installed`) — where the item is now. Nothing is rolled
back: the target receives before the source loses, so the item is never in
neither. The commits land on whatever branch each live checkout has — normally
its default branch.
