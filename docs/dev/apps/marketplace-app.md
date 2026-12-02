# The Marketplace app (`src/apps/marketplace/`)

The built-in app for browsing every source of installable content, installing
items from them, and adopting specs. It is a thin client: it renders whatever
`GET /api/marketplace` returns and posts operations back to the same route. It
never touches the filesystem and never sees a path — which is why the 034/035
layout changes (items moving under `items/`, install becoming a single symlink)
required no functional change to it at all.

Specs: `028-marketplace-sandbox` (item semantics, sandboxing, and the UI
requirements UI-001…UI-006), `034-user-apps-marketplace-parity` (a local
marketplace as one source among equals), `035-install-by-symlink` (what
installing does), `057-item-plugin-platform` (consent for server code, the one
uninstall), `071-multiple-user-marketplaces` (any number of the user's own
marketplaces, and moving an item between them).

---

## Master-detail layout

```
┌──────────────┬──────────────────────────────────────────────┐
│ SOURCES      │  Add marketplace by git URL         [Add]    │
│              │  Filter items…                               │
│ All      12  │ ┌──────────────────────────────────────────┐ │
│ ─────────    │ │ ▼ My Apps            (yours) …      3  ⋯ │ │
│ My Apps   3  │ │   [item] [item] [item]                   │ │
│ BOS Mkt   8  │ ├──────────────────────────────────────────┤ │
│ Skills !  1  │ │ ▶ BrowserOS Marketplace  https://…  8  ⋯ │ │
└──────────────┴──────────────────────────────────────────────┘
        master                        detail
```

**Master (`<aside>`)** — an **All** entry followed by one entry per source, in the
order the API returns them: the user's own marketplaces first (sorted by id), then
the registered ones. Each row shows the number of items currently matching, marks a
source whose manifest failed to parse — or one of the user's that is not a git
repository — with a `!`, and tags each of the user's own as `(yours)`. Rendered by the `SidebarEntry`
component at the bottom of the file.

**Detail** — the "add a marketplace" field, the text filter, error/notice banners,
then one `<section>` per source exactly as before, except each is now collapsible.

---

## The two filters compose

There are two independent filters, and one rule that matters:

```ts
const byRepo = catalog.map((mk) => ({ mk, items: q ? mk.items.filter(...) : mk.items }));
const shown  = byRepo.filter(({ mk }) => selectedRepo === null || mk.id === selectedRepo);
const totalMatches = byRepo.reduce((n, r) => n + r.items.length, 0);
```

The text query is applied **once**, per source, into `byRepo`. The sidebar counts
and the detail view both derive from that single result. Computing the counts
separately would let the sidebar claim a number the detail view doesn't show —
the same class of drift as two registries scanning the same directory
independently (see [design heuristics](../design-heuristics.md)).

`selectedRepo === null` means **All**. Only the repo filter is a *selection*; the
text query never changes which sources are listed, only their counts and contents.

---

## Collapse behaviour

Collapsed sources live in a `Set<string>` — **expanded is the default**, so a new
source appears open rather than hidden.

- The section header *is* the toggle (`aria-expanded` reflects state).
- The Sync/Remove actions sit inside the header, so their container calls
  `stopPropagation()` — otherwise syncing a marketplace would also fold it.
- The header, its actions and any manifest error stay visible while collapsed;
  only the item grid unmounts.
- **Selecting a collapsed source expands it** (`selectRepo`). Selecting something
  and landing on an empty-looking pane would be a dead end.

---

## What the app knows about installing

Almost nothing, deliberately:

- **One item, one click.** An item is a single thing even when it bundles several
  facets (the Terminal item ships both an app and a service), so `installItem()`
  installs every facet the item offers in one operation. Adopting a spec stays
  separate — it forks a copy for editing rather than installing the original.
  The fork is a **new item of the user's own**, in `<marketplace>/items/<id>/specs/001-<id>/`
  — its first feature (092; or the source's own spec folder and method, e.g. OpenSpec's
  `openspec/`, 087)
  of one of their marketplaces (`adoptSpec()` → `createItemSpec({ specFiles })` → `installItem()` — the one
  item-creation path), written on a feature branch like any spec write. Its id
  comes from the item's name and is de-duplicated, so a fork of an installed
  original gets `<id>-2`: one id, one install link. Every file is carried,
  binary ones byte for byte (055 FR-014); a **symbolic link** — the spec folder
  itself, or anything in it — is refused by name, as a build refuses one
  (055 FR-015), and so is a folder whose real path leaves the marketplace's
  repository: following one copied host files into the user's own marketplace,
  and skipping one silently adopted a spec with a hole in it. The Marketplace has no feature
  branch of its own, so **Adopt spec** hands off to Build Studio
  (`launch("build-studio", { adopt })`), which asks for one exactly as "New app"
  does — and, since no heading decided it, which of the user's marketplaces the
  fork goes in when they have more than one — and opens the adopted spec under that
  marketplace's heading. (Adopting used to copy the
  folder to the root of `user-specs` and commit onto its master — off-branch,
  and invisible, since a store's top level holds only Projects.) That fork is
  distinct from an installed item's `spec/` facet showing up **in place** as its
  own store in Build Studio (`src/lib/specs/item-stores.ts`) — adopting makes a
  disconnected copy to build on top of; the in-place store is the live spec that
  documents this exact installed item, editable only when the item is local. This
  is also how a marketplace item's spec is *authored* in the first place — Build
  Studio's `specify` step calls `installItem()` (via `createItemSpec()`/
  `app_spec_create`) with just a `spec/spec.md` file, bringing the item into
  existence — symlinked, git-committed — before any app/service/plugin code
  exists at all.
- **Every facet is installable, including the ones with no UI.** `voiceEngine`,
  `integration` and `serverPlugin` count via `hasPluginFacet()`, and all three
  go through the same `install-item` op — the server installs the item's
  `plugin/` facet whichever key the catalog uses, so a plugin-only item installs. Leaving them out
  is what made Live Avatar unable to be installed at all once it stopped shipping
  an `app` facet: the item was real, active and invisible to the one screen that
  could install it.
- **Installed state comes from elsewhere.** The app cross-references the OS store
  (`useOSStore(s => s.apps)`), `/api/skills` and `/api/services`, plus
  `installedItemIds` from `GET /api/marketplace` — the 035 shared scan, and the
  only answer that works for a facet with no registry of its own (a plugin). It
  rides *alongside* the catalog rather than as a field on `MarketplaceItem`,
  because that type is the manifest's own schema and gets written back to disk.
  App ids *are* item ids, so every comparison is a plain id match.
- **Consent is the server's question, not the app's.** An item from a
  marketplace other than the user's own that ships server code — a plugin or a
  service — installs only with the user's consent for that item (057 FR-005a).
  The app holds no copy of that policy: `install-item` answers **409**
  `{ code: "plugin-consent-required", itemId, itemName, marketplaceId, ships, uses, capabilities, commit }`,
  `rawOp` keeps the response body on the error it throws (`OpError`), and on
  that `code` the app shows
  `PluginConsentDialog` (`src/components/apps/PluginConsentDialog.tsx`).
  **Trust and install** repeats the same op with `trust: true` and the
  full commit ID from the question. **Cancel**
  installs nothing. The same question asks for the **capabilities** a
  third-party app declares, which `trust` grants (035) — also for an item that
  ships no server code (`ships: []`, titled "<item> asks for access to BOS"); the
  dialog lists them in the words Settings → Apps uses
  (`src/components/apps/capability-labels.ts`). A method pack's module prompt is asked before the consent, so
  a user who declines the modules never sees a trust prompt, and the trusted
  repeat reuses the answer. The `window.confirm` the app used for method packs
  alone is gone. **Sync** asks the same way: a sync that would change the code of
  an installed item that needs consent answers 409 with `items` and `commit`.
  The repeat can advance only to that commit, while it is still a fast-forward
  from the clone and reachable from upstream. Install and sync serialize on
  the clone. If the approved commit is no longer eligible, the current update
  must be reviewed. A trusted request without a full commit ID returns 400;
  a plugin that fails to reload is named, with its cause, in the notice line
  (`reloadFailures`). See [Item plugins §9](../plugins/item-plugins.md#9-consent-for-server-code).
- **Uninstall is one op too.** `uninstall-item` (`{ itemId, deleteData? }`) is
  `uninstallItem` (`src/system/items/uninstall.ts`) — the one uninstall behind
  Settings → Apps and the agent's `app_uninstall` as well. It removes whatever
  the item installed, dispatching on the facets that are actually INSTALLED
  (from the scan) rather than on what the manifest currently claims — so it
  still works after the marketplace it came from was removed, or after a facet
  stopped being declared while remaining installed here. It unloads the plugin
  and its hook sets, stops the service, revokes the consent, removes the agents
  the item brought unless the user edited them, and deletes the item's data only
  when asked. The Uninstall button opens `UninstallItemDialog`
  (`src/components/apps/UninstallItemDialog.tsx`), which says what goes and
  offers **Also delete <name>'s data** (off by default, shown only when the item
  has data); the edited agents it kept go into the notice, and its warnings into
  the error line ("Uninstalled …, but: …").
- **"Is it the user's own?" is the server's `writable` flag**, never an id the
  client knows. `listCatalog()` (`src/lib/marketplace/client.ts`) adds one entry
  per marketplace under `user-marketplaces/` with `writable: true`, keyed by its
  folder id; the section title and the sidebar label come from that repo's own
  `marketplace.json`, so one of the user's that is a published marketplace shows
  that marketplace's name. The behavioural branches on `writable` are the button
  label ("Rescan" vs "Sync"), hiding "Remove" (the user's own are removed in
  Settings → Repositories, which deletes them), the `(yours)` tag, and **Move to…**.
- **Move to… (071).** Shown on each item of a `writable` marketplace when the user
  has more than one usable marketplace of their own. It opens `MoveItemDialog`
  (`src/components/apps/MoveItemDialog.tsx`): pick the target, and the dialog asks
  `GET /api/items/move?itemId=&to=` what the move would do — or why it would be
  refused (an open feature branch on the item, the target already holding that
  folder) — and whether the target pushes automatically; **Move** posts to
  `POST /api/items/move`, the one `moveItem`. A move that stopped part-way is
  reported in the app's message line with the step it stopped at and where the
  item is now (which repository has it, whether it is installed — nothing was
  rolled back). The
  move commits directly to both live repositories — see
  [Installed apps](./installed-apps.md#moving-an-item-to-another-of-your-marketplaces-071).

---

## Tests

`e2e/036-marketplace-master-detail.spec.ts` covers the sidebar contents and
counts, source filtering, All clearing the filter, collapse/expand from the
header, and the two filters composing. It stubs `GET /api/marketplace` so the
assertions are about UI behaviour rather than whatever marketplaces happen to be
registered in the dev data directory.

One gotcha when writing locators here: a source's name appears **twice** on
screen — once as a sidebar entry, once as its section header — so sidebar
assertions must be scoped (`page.locator("aside")`) or Playwright's strict mode
fails on the ambiguity.
