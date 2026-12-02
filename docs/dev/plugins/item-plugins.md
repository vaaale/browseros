# Item plugins (the `plugin/` facet)

An installed item may ship a `plugin/` facet: server code BOS loads into its own
Next.js process. Through the SDK it is handed, that code can add hook sets to the
assistant's runs, keep its own data, read and write the user's files, serve
routes, and send events to its own app. Spec:
`user-specs/app-infrastructure/057-item-plugin-platform/`.

BOS's own built-in plugins (`bos-compaction`, `bos-memory`, `bos-self-heal`) are
not item plugins; they register into the same plugin registry directly — see
[Plugin pipeline](plugin-pipeline.md).

> **This is a contract, not a sandbox.** An item's plugin runs in-process, with
> Node's full access and everything BOS can reach. The SDK's refusals keep each
> registration, file and store with its one owner and stop mistakes; they do not
> contain hostile code. The trust decision is the user's consent at install (§9).

---

## 1. Layout and loading

```
<item>/plugin/
├── bos-plugin.json     # { id, name, version, description?, bosVersion?, sdkVersion?, entry?, uses? }
└── index.js            # the entry (manifest `entry`, default index.js), CommonJS
```

- **The manifest's `id` must be the item's id** (FR-003). The loader reads
  `plugin/bos-plugin.json` through the item link `system/<id>` and refuses a
  mismatch: `plugin manifest id "<m>" does not match its item "<itemId>" (<manifest path>) — …`.
  `installItem` checks the same thing from its input files before it writes or
  commits anything.
- **`uses` declares what the plugin uses beyond running** (065 FR-009) — today
  `"embeddings"` (`sdk.embeddings`, §15) and `"mcp"` (`sdk.mcp`, §17; 062), in
  the order the item lists them. The vocabulary is
  `PLUGIN_USES` in `src/lib/bos-plugins/types.ts` (framework-free, so the UI
  renders from it). Absent means nothing; anything but a list of known names —
  `"embeddings"`, `["embedding"]`, `[7]` — fails the install and the load,
  naming the file and the vocabulary. The declaration is **shown** to the user
  (the install and sync consent, §9; Settings → Apps), never toggled.
- **One reader.** `src/lib/bos-plugins/manifest.ts` (`readPluginManifestAt`,
  `checkPluginManifest`, `pluginUsesOf`) is the only code that judges the
  manifest: the loader, `installItem`'s input check, `/api/items`
  (`src/system/items/views.ts`) and the install and sync consent all go through
  it, so the SDK gate, the dialogs and Settings cannot disagree about what an
  item declares (065 D-5). `declaredItemName` reads only its `name`, for display.
- The entry is loaded with Node's own `require` (`createRequire(entry)(entry)`),
  not an ESM `import()`, so an unload can purge it from the cache (§10). It is
  required by the item's **real path** — where `system/<id>` points at load
  time, resolved with `fs.realpath` — never through the link (§10). Two export
  shapes are accepted:

  ```js
  // 1. A factory — it receives the item's SDK.
  module.exports = (sdk) => ({ activate: async (ctx) => {}, deactivate: async (ctx) => {} });
  // 2. An object — it gets no SDK and can register nothing.
  module.exports = { activate: async (ctx) => {}, deactivate: async (ctx) => {} };
  ```

- `activate(ctx)` / `deactivate(ctx)` get `{ pluginId, log }`; `log.info/warn/error`
  writes to BOS's logger under the component `bos-plugin.<id>`.
- **Who loads it** (`src/lib/bos-plugins/loader.ts`, keyed by item id):
  - the boot step `item-plugins` (`loadAllPlugins`, `src/lib/boot/steps.ts`),
    after the link migrations and the consent pass, for every installed item with
    a `plugin` facet. One failure does not stop the others; each is recorded
    (`during: "boot"`) and shown in Settings → Hooks;
  - a Marketplace install (`installMarketplaceItem`), which links the item and
    loads its plugin before its other facets;
  - an install into one of the user's marketplaces (`installItem` — `app_install`, `app_build`) into this
    process's live root. A branch install loads nothing in base; the preview's own
    boot loads it.
- Every load first checks consent (`assertMayRunItemCode`, §9), so boot, install
  and reload are gated by the one policy.
- A load that fails — unreadable manifest, an entry that throws, an `activate()`
  that rejects, a refused registration — releases whatever the plugin registered
  before failing and rejects with the cause. An install never reports success for
  a plugin that is not running.
- `#bos-plugin-sdk` (`src/lib/bos-plugins/sdk/index.ts`) exports **types only**
  (`ItemSdk`, `BosPluginModule`, `RouteHandler`, `EmbeddingResult`,
  `ItemEmbeddings`, `PluginUse`, `EmbeddingsErrorName`, and since 062 `ItemMcp`,
  `McpProgress`, `McpCallResult`, `McpErrorName`, `ItemToolDeclaration`,
  `ItemToolContext`, `ItemToolHandler`, …). It used to re-export the raw
  `register*` functions, which let a plugin register under any id and outside its
  ledger.

---

## 2. The SDK, bound to its item

`makeItemSdk(itemId, …)` (`src/lib/bos-plugins/sdk.ts`) builds the object the
factory receives. Every call is checked before it reaches a registry (FR-002):

| Registration | Key | Rule |
|---|---|---|
| `registerRoute(pluginId, method, path, handler)`, `unregisterRoutes(pluginId)` | the plugin id | `pluginId` must be the item's own id |
| `registerSettingsPanel({ pluginId, … })`, `unregisterSettingsPanel(pluginId)` | the plugin id | same |
| `readConfig(pluginId)`, `patchConfig(pluginId, patch)` | config namespace `plugin:<id>` | same |
| `registerHooks({ id, … })` | `<itemId>:<id>` | namespaced by construction (§3) |
| `registerVoiceEngine`, `registerIntegration`, `registerAdapter`, `registerWebhookHandler`, `registerAdditionalCapabilities` (and each `unregister*`) | their own key spaces | the key must not be held by another owner — another item, or BOS itself |

A refusal throws `ItemRegistrationRefusedError`, naming both ids:
`plugin "<itemId>" may not register voice engine "<key>": it belongs to "<owner>"`.
Thrown from the factory or `activate()`, it fails the load.

**Who owns a key is read from the ledgers.** Every registration is recorded in the
item's ledger (`src/lib/bos-plugins/ledger.ts`), kept in the one loaded-plugins map
on `globalThis` — Next compiles instrumentation and the route handlers into
separate module graphs, and both must see the same answer. `ownerOfRegistration`
scans the ledgers; a key the registry holds that no ledger records belongs to BOS
(`BOS_OWNER` — a built-in engine, a static capability id). An item is in the map
from the moment its load begins, so two items loading at once cannot both take
one key.

**BOS releases the ledger, not the plugin.** Unloading releases every route,
panel, engine, integration, adapter, webhook handler, capability, hook set and
tool (§18) the item registered — whether or not its `deactivate()` unregistered them, or threw
half-way (`tests/apps/item-sdk-binding.test.ts`,
`tests/apps/plugin-item-lifecycle.test.ts`).

The surface after 057, 059, 060, 065 and 062:

```ts
sdk.itemId
sdk.registerHooks(set)            // §3 — only while the plugin loads
sdk.data                          // §4
sdk.vfs                           // §5
sdk.events.emit(event)            // §7 — returns the event's seq
sdk.conversations                 // §12
sdk.llm.complete(opts)            // §14
sdk.embeddings.embed(texts, opts) // §15 — needs "uses": ["embeddings"]
sdk.mcp.servers / listTools / callTool // §17 — needs "uses": ["mcp"]; as one of its own agents
sdk.registerTool(decl, handler)   // §18 — only while the plugin loads
sdk.registerRoute(...)            // §6
sdk.registerSettingsPanel(...)    // plugin-pipeline.md §10
sdk.registerMethodSource(source)  // a method pack's upstream source — method-packs.md, "Upstream releases" (074)
sdk.readConfig(id) / sdk.patchConfig(id, patch)
sdk.registerVoiceEngine(...) / registerIntegration(...) / registerAdapter(...) /
  registerWebhookHandler(...) / registerAdditionalCapabilities(...)   // + unregister*
```

**Types for plugin code** come from `#bos-plugin-sdk` (types only — the SDK
itself is the factory's argument): `BosPluginModule`, `VoiceEnginePlugin`, …,
and since 067 `RunContext` (every hook's `ctx`, with `sets` and `signal`),
`PrepareTurnContext` (`prepareTurn`'s, with `progress`), `RunFailure` /
`HookRunFailure` (`run_finished.failure`) and `VoiceEngineErrorName`
(`"VoiceNotFoundError"` — the name a voice engine throws when its server no
longer has a voice; [voice mode](../features/voice-mode.md)). CommonJS plugin
code cannot `instanceof` BOS's classes, so errors are told apart by `err.name`
(the 065 `EmbeddingsErrorName` precedent).

---

## 3. Hook sets — `sdk.registerHooks`

```ts
// src/lib/bos-plugins/types.ts
interface ItemHookSetDeclaration {
  id: string;               // /^[a-z0-9][a-z0-9._-]{0,63}$/, unique within the item
  name?: string;            // Settings → Hooks shows "<item> · <name ?? id>"
  description?: string;
  scope?: { owners?: "any" | Array<"bos" | "self">; runKinds?: RunKind[] };
  hooks: Partial<BosPluginHooks>;
  cueReplay?: { suppress: string[] };   // §16
  budgets?: { prepareTurn?: number };   // ms, ≤ 600000 — 067
}
```

**`budgets`** (067): a longer limit for `prepareTurn` — long work the reply needs
first, like re-indexing a chat after the embeddings model changed — instead of
the 15 s every hook gets. Only `prepareTurn` takes one, only when the set
declares it, as a whole number of milliseconds up to BOS's ceiling of 600 000
(10 min). Anything else is refused by name and the load fails:
*only prepareTurn takes a budget — every other hook keeps 15000 ms*,
*its prepareTurn budget 900000 ms is above BOS's ceiling of 600000 ms (10 min)*.
Settings → Hooks shows the budget on the set's *Prepares* chip.

```js
sdk.registerHooks({
  id: "turn",
  scope: { owners: ["self"] },
  budgets: { prepareTurn: 300_000 },
  hooks: {
    prepareTurn: async (view, ctx) => {
      if (!ctx.sets.includes(`${sdk.itemId}:memory`)) return; // BOS's compactor serves this run
      for (const batch of batches) {
        ctx.progress(`re-indexing ${done} of ${total} messages`);
        await sdk.embeddings.embed(batch, { signal: ctx.signal }); // Stop aborts it
      }
    },
  },
});
```

A set may observe `onSpeechSettled(settlement, ctx)` (061): one call per assistant
message of a chat run in scope, once its speech is over — `spoken`, `stopped`, `failed`
(with the engine's message) or `not-spoken` — decided on the server, so it comes even
when the tab that was speaking has closed. With `scope: { owners: ["self"] }` an item
hears only its own conversations' speech. See
[voice mode](../features/voice-mode.md#speech-settlement--decided-on-the-server).

```js
module.exports = (sdk) => {
  sdk.registerHooks({
    id: "notes",
    name: "Session notes",
    scope: { owners: ["self"], runKinds: ["chat", "named-delegation"] },
    hooks: {
      extendSystemPrompt: async (ctx) => `Notes for ${ctx.conversationId} …`,
    },
  });
  return { activate: async () => {} };
};
```

Rules (`registerItemHookSet`, `tests/apps/item-hook-sets.test.ts`):

- **Only while the plugin loads** — in its factory or `activate()`. Later it is
  refused, so the step that switches the sets on sees every one of them.
- An id registered twice in one load, a hook point that is not one of
  `HOOK_POINTS`, and a hook that is not a function are refused by name.
- The scope is normalised by `normalizeScope`: a missing field falls back to the
  default (`owners: ["bos"]`, `runKinds: ["chat"]`) on its own, `"self"` means
  this item, an unknown owner or run kind is refused. **No scope means BOS-owned
  chat runs only.**
- The set becomes a plugin in the one registry, id `<itemId>:<id>`, switched on
  at install after BOS's built-ins; a set the user switched off stays off across
  reinstalls ([Plugin pipeline §5](plugin-pipeline.md#5-item-hook-sets)).

Where a set runs is decided by `selectRunHooks`, for every run kind
([Plugin pipeline §4](plugin-pipeline.md#4-scopes-and-the-one-selection-function)).
Its hooks are guarded and time-limited like every plugin's (15 s), and a failure
is shown as its last error in Settings → Hooks — **except a provider's**. A
provider (`composeSystemPrompt`, and the compactor from 060) supplies something
there is exactly one of, so two sets declaring it for one scope is refused at
selection naming both, and a failure or timeout **fails the turn** rather than
being contained: a contained one would send BOS's default prompt in the item's
place, which looks like a working run
([Plugin pipeline §1](plugin-pipeline.md#1-what-a-plugin-can-do)).

A set scoped to `"self"` alone runs only in `app.<itemId>.<uuid>` conversations,
which no outside caller can start yet (§12): until 058, only an in-process starter
reaches it.

---

## 4. `sdk.data` — the item's own data

`src/lib/bos-plugins/item-data.ts`. The directory is
`<canonicalDataDir()>/app-data/<itemId>/` — in **canonical** data, so it survives a
discarded preview the way conversations do, and never inside the item, which is a
git checkout that may be read-only.

```ts
interface ItemData {
  readonly dir: string;
  readJson(rel): Promise<unknown | undefined>;    // undefined only when absent; damaged → throws naming the file
  writeJson(rel, value): Promise<void>;
  readFile(rel): Promise<Uint8Array | undefined>; // undefined only when absent
  writeFile(rel, bytes: Uint8Array | string): Promise<void>;
  list(rel?): Promise<{ name; type: "file" | "dir"; size; mtimeMs }[]>; // never an in-flight write's temp file; safe beside writes
  exists(rel): Promise<boolean>;
  remove(rel): Promise<void>;
}
```

- Paths are relative and POSIX. One that resolves outside the directory (`..`, an
  absolute path, a backslash, a drive letter) is refused naming it.
- **Reserved names** (`ITEM_DATA_RESERVED`): `conversations` belongs to the
  conversation store (058), `storage.json` to the app `storage` capability
  (below). Any path at or under one is refused.
- A `remove` of the directory itself (`""`, `"."`, `"a/.."`) is refused — it
  contains the reserved entries; a write to the directory itself is refused too.
- Writes are atomic (`writeFileAtomic`) and queued per file on the process-wide
  write queue; nothing is created until the first write. Ordering holds within one
  process, not between a base and a preview writing the same file.
- Uninstall keeps the directory; the uninstall dialog's **Also delete data**
  removes it (§13).

**App storage lives here too** (FR-013a). The app `storage` capability
(`src/lib/apps/app-storage.ts`) keeps an app's key/value store at
`app-data/<id>/storage.json` — an installed app's id is its item's id — and
mirrors every write to the legacy `<canonical>/app-storage/<id>.json`, which older
BOS versions still read and write. A read loads both; if they differ, the later
one wins wholly and is copied over the other. The mirror goes when no supported
older version can share the data.

---

## 5. `sdk.vfs` — the user's files

`src/lib/bos-plugins/item-vfs.ts` gives the VFS module's own functions
(`src/os/vfs.ts`) — `list`, `stat`, `readText`, `readBuffer`, `writeText`,
`writeBuffer`, `mkdir`, `rename`, `remove` — with two kinds of path refused:

| Refused | Why |
|---|---|
| `/Documents/Chats` (`CHATS_DIR`, `src/os/chats-dir.ts`) | conversations are written by their store only |
| every branch-scoped prefix — `/Specs`, `/Projects`, `/Docs`, and any mount registered with `{ branchScoped: true }` (`vfs.branchScopedPrefixes()`) | the mount answers per feature branch, which a plugin call does not have |

- Any call is refused when its path equals or lies under a refused entry.
- A `remove`, and a `rename`'s source, are also refused when the path
  **contains** one: `remove("/Documents")` would delete `Documents/Chats` with it,
  and `remove("/")` everything. A `rename`'s target is refused when it lies under
  one.
- Branch-scoped is a property of the mount, declared where it is registered
  (`src/lib/specs/spec-mount.ts`), so a branch-coupled mount added later is refused
  without a list here to update.

The message names the path and the reason:
`plugin "<id>" may not remove /Documents: it contains /Documents/Chats, which is
written by the conversation store only` (`tests/apps/item-vfs.test.ts`).

---

## 6. Routes — `/api/plugin/<id>/<path>`

`sdk.registerRoute(itemId, method, path, handler)` adds a route under
`/api/plugin/<itemId>/` (`src/app/api/plugin/[pluginId]/[...path]/route.ts`).
Methods are `GET`, `POST`, `PUT`, `DELETE`, `PATCH`; the path matches exactly.
The handler is `(req: Request, ctx: { pluginId, log }) => Promise<Response>`;
`ctx.log` writes to `logger()` under `bos-plugin.<id>`, and a handler that throws
is logged there with its cause and answered 500 with its message. An item with no
routes, or a path no route matches, is a 404.

**A plugin route answers BOS's own pages** (`src/lib/bos-plugins/route-caller.ts`).
It serves a request whose `Sec-Fetch-Site` is `same-origin` or `none`, or absent
(a server-side caller), through the shared guard `isSameOriginRequest`
(`src/lib/http/same-origin.ts`). Anything else is refused with 403 — without this,
a no-CORS request from any web page could make an installed plugin act on the
user's BOS. One exception: a **GET** under the path a plugin-served app declares
in its `app.json` `appUrl` (`/api/plugin/<id>/<rest>`), because that app runs in an
opaque-origin frame and every file it loads arrives cross-site. Not another method
there, not a route beside it, not an `appUrl` that is the plugin's whole root
(`tests/apps/plugin-route-origin.test.ts`). (A cross-site request that is not a
read never reaches the route at all: `src/proxy.ts` refuses it for every `/api`
route — [design heuristics](../design-heuristics.md), "Another origin's writes
are refused once, in the proxy".)

**A marketplace item's plugin answers carry the app sandbox.** Every response
of a `marketplace`-origin item's plugin route — a plugin-served app's page above
all — gets `Content-Security-Policy: sandbox allow-scripts allow-forms
allow-popups` (`itemPageHeaders`, `src/os/app-sandbox.ts`), the tokens of the
opaque-origin frame BOS draws around it. Opened outside BOS's window, the page
still has an opaque origin, never BOS's. An item of the user's own gets no such
header (`tests/apps/app-page-sandbox.test.ts`).

Two consequences:

- a plugin route cannot be the target of a cross-site navigation. **An OAuth
  redirect must come back through BOS's own `/api/integrations/oauth`**, as
  integrations already do;
- an opaque-origin app cannot call its plugin's routes itself — it goes through the
  parent frame (§8). A same-origin app may call them directly.

---

## 7. Events — `sdk.events.emit`

`sdk.events.emit(event)` sends an event to the item's own app
(`src/lib/bos-plugins/events.ts`, FR-020) and returns its sequence number.

- One ring per item, in memory: at most **2,000 events or 1 MB** of JSON
  (`ITEM_EVENT_LIMITS`), oldest dropped first. Never persisted, never in BOS's
  event store (`src/lib/events/`).
- An event must be a JSON object of at most 1 MB; anything else throws.
- Each ring has a random **epoch**, so a subscriber whose cursor came from an
  earlier BOS process is told so rather than waiting for `seq` to catch up.
- The ring survives a plugin reload; uninstall drops it and ends every open stream.

The stream is `GET /api/plugin-events/<itemId>?since=<seq>&epoch=<e>` — NDJSON,
replay then tail, a `ping` line every 15 s:

```json
{"type":"hello","epoch":"…","oldest":41,"latest":2040}
{"type":"gap","missed":40}
{"type":"event","seq":41,"event":{"topic":"state.changed"}}
```

`missed` is `null` when the cursor came from another epoch. The route refuses a
cross-site caller (403), an item whose plugin is not loaded (404) and a bad
`since` (400).

**The app hears them** through `window.__bos.plugin.subscribe(cb, { since? })`
(`src/lib/iframe-sdk/index.ts`). The parent frame's plugin broker
(`src/components/apps/plugin-broker.ts`) keeps one stream per app per desktop,
reopened at a lower cursor when a window needs older events and reconnected with
backoff after a drop, and pushes each window only what lies past its own cursor.
The callback gets `{ kind: "event" | "gap" | "reset" | "error", seq?, event?, missed?, error? }`:
`gap` says how many events were dropped before this frame read them, `reset` that
BOS restarted and the events start over, `error` that the subscription failed —
it is over, and subscribing again tries afresh. The frame keeps its own cursor, so
subscribing again resumes after the last event it heard
(`tests/apps/plugin-subscribe.test.ts`, `tests/apps/iframe-sdk-plugin-events.test.ts`).

---

## 8. The app's `plugin` capability

An item's app talks to its own plugin through the `plugin` app capability
(FR-019):

```ts
window.__bos.plugin.call(path, { method?, query?, body?, contentType? })
  // → { status, contentType, body }   body: parsed JSON for application/json, else an ArrayBuffer
window.__bos.plugin.subscribe(cb, { since? })   // → unsubscribe; §7
```

- A non-2xx answer rejects with the plugin's own message; a **404** rejects with
  `err.name === "NotFoundError"`, so an app can tell "that record is gone" (a
  window re-reading something another deleted) from a failure without reading
  the message.
- The parent frame performs the request (`plugin:call`, `plugin:subscribe`,
  `plugin:unsubscribe` in `IframeApp.tsx`'s `CAP_FOR_METHOD`). The app id is the
  parent's, never the frame's.
- The URL is built by `confineUrl` (`src/components/apps/confine-url.ts`) from
  `/api/plugin/<appId>/` and the app's relative path, judged on the **resolved**
  URL: a path with a scheme or a leading `//`, a `..` segment (also spelled
  `%2e%2e`, `.%2e`), a backslash, `?`, `#` or a control character is refused
  naming it; a query goes in `query`. The parent's request is same-origin, so a path that escaped
  would be BOS calling any of its own routes. `services:call` goes through the
  same function.
- A param naming another item (`itemId`, `pluginId`, `appId`) is refused.
- A body is sent as JSON, text or bytes; a non-2xx answer rejects with the
  plugin's own error.
- **Declaration-gated**, like `assistant`: grantable only when the app's own
  `app.json` lists `"plugin"` in `capabilities`. The one gating set is
  `DECLARATION_GATED_CAPABILITIES` in `src/os/types.ts`; the capabilities route
  enforces it and Settings → Apps shows the row only for a declaring app. The
  grant does not switch the item's hook sets on or off — that is Settings → Hooks.
- Same-origin (`origin: "local"`) apps keep their trust: they reach every `/api`
  route, the plugin routes included, without the capability (FR-020a).

`e2e/057-plugin-channel.spec.ts` drives the whole channel: an opaque-origin app
calls its plugin, hears its events, and keeps hearing them across an update.

---

## 9. Consent for server code

`src/system/items/origin-opt-in.ts` is the one policy for an item's server code —
method packs, plugins and services alike (FR-005a):

- `requiresOriginOptIn(facets, origin)` — an item with a `plugin` or `service`
  facet, or a method whose descriptor declares `tools` (the `tools` facet,
  `declaresMethodTools`: executables `run_command` puts on `PATH` for every run the
  method applies to), from any marketplace but the user's own (`origin !== "local"`)
  runs only with an opt-in recorded **for that item**. The user's own items — in any
  of their marketplaces under `user-marketplaces/` (071), all trusted — need none.
- `assertMayRunItemCode(item)` throws `ItemOriginRefusedError`
  (`code: "plugin-consent-required"`) without one. The plugin loader (every load),
  the method-pack registration and `ServiceManager.startOnce` (boot, a manual
  start, a crash restart) all check it; a refused service is shown stopped with
  the reason in Settings → Services.

**Install.** `POST /api/marketplace {op: "install-item"}` for such an item answers
**409** `{ error, code: "plugin-consent-required", itemId, itemName,
marketplaceId, ships, uses, commit }` before anything is linked or loaded. `ships` lists
`plugin`, `service` and `tools`; for `tools` the dialog adds that the method puts
programs on the `PATH` of every command an agent runs for work it governs.
A marketplace tools pack installed before its consent was asked about — and with
no opt-in on record from a plugin — does not register at boot until the user
installs it again from the Marketplace and answers the dialog. `uses` is what
the clone's `plugin/bos-plugin.json` declares (§1; `[]` without the
declaration), and the dialog adds a sentence for each — "It also sends text to
your **embeddings model** (Settings → AI Provider) — on a paid provider, that is
billed to you." (065 C-2). The Marketplace shows
its consent dialog (`src/components/apps/PluginConsentDialog.tsx`); **Trust and
install** repeats the request with `trust: true` and that `commit`. The server
records the opt-in and installs only while the clone is still at that commit.

**The same question carries the app's capabilities** (035). A third-party app is
granted what its `app.json` declares under `capabilities` only by this answer, so
the 409 also carries `capabilities` — the declared ones the install would grant —
and an item that ships **no** server code but declares capabilities is asked too,
with `ships: []` (the dialog is then titled "<item> asks for access to BOS"). The
dialog lists each with its words from `src/components/apps/capability-labels.ts`
(the vocabulary Settings → Apps uses), and **Trust and install** grants exactly
those. The user's own items are granted what they declare without asking. See
[installed apps](../apps/installed-apps.md) and
`tests/apps/install-grants.test.ts`. If the install then
fails, the consent this request recorded is revoked, and a fresh install is rolled
back (an update stays installed): no consent recorded by a failed install outlives
it (`tests/apps/plugin-consent.test.ts`).

**Sync.** `op: "sync"` fetches the marketplace first. If the update changes the
directory of an installed item that needs consent, it answers 409
`{ code: "plugin-consent-required", marketplaceId, items, commit }` and leaves the clone
where it was. Each of `items` is `{ itemId, itemName, addsUses }`: what the
upstream `plugin/bos-plugin.json` declares beyond what the item declares now,
read by the same reader from the resolved commit —
the dialog says "<item> now also sends text to your embeddings model …" for
each. An upstream declaration that is invalid refuses the sync by name before
the fast-forward. The dialog lists the items and its repeat advances to the
approved `commit` only. It then reloads installed plugins and restarts
each changed service, returning `{ reloaded, reloadFailures }`
(`tests/apps/sync-consent.test.ts`). Code changed outside BOS — a manual
`git pull` in the clone — is not asked about.

**Every other move of such a repository asks the same way.** The consent check,
the agent re-seed and the reload are not the sync's own: they are **the item
update**, `updateHostedItems(repo, { target, consented, source }, move)` in
`src/system/items/update.ts`, around whatever moves the checkout. The sync's move
is `merge --ff-only @{upstream}`; the others are Settings → Repositories' Pull
(fast-forward or rebase) and **Adopt remote content**, the setup wizard's
adoption of a URL into one of the user's marketplaces, and the reconciliation pipeline
(`src/lib/gitops/reconcile.ts` — `git_merge`/`git_sync`, a conflicted Pull's
escalation, the Supervisor's coupled-repo resolution). A move made in ANOTHER
process — the Supervisor's promote merging into one of the user's canonical marketplaces — is
announced to base afterwards (`POST /api/items/update`), which runs the
after-move half, `updateItemsMovedFrom`
([live version control](../self-modification/live-version-control.md)). Which items a repository
hosts is decided by path: installed items whose real folder is in its own work
tree (not in a repository nested under it). A repository hosting none is just
moved. The user's own items (`origin: "local"`, any of their marketplaces) never
need consent, so a Pull of one of their marketplaces never asks; a move that would change a consented
marketplace item's code and has no dialog to ask with — the pipeline, the
Repositories page — is **refused by name** before anything moves
(`plugin-consent-required`; the Pull answers 409 with `items`), pointing at the
Marketplace's sync. The Role Play app once called a route its still-loaded 0.1.0
plugin did not have, after a Pull of the user's marketplace brought 0.4.0 and nothing else
happened (`tests/apps/repository-pull-updates-items.test.ts`).

**Uninstall** revokes the opt-in and removes the app's grants, so a reinstall,
which may bring different code, asks again.

**The file** is `dataDir()/system/.method-pack-opt-ins.json`, a JSON list of
item ids. The name predates 057 and is kept because older BOS versions read it to
decide whether a pack may register. It sits beside the install links in
per-process data, so a consent given in a preview goes with that preview's
install. Record and revoke are queued read-modify-writes; a damaged file is an
error, never "no opt-ins".

**Installs from before 057** had no way to record consent. The boot step
`plugin-consent-grandfather` (after the link migrations, before `item-plugins`)
records an opt-in for every installed marketplace item with a plugin or service,
then writes `system/.plugin-opt-ins-grandfathered`. The marker is written only
after every record succeeded, so a failed pass is retried on the next boot; after
it, consent comes from the install dialog only
(`tests/apps/plugin-consent-grandfather.test.ts`).

---

## 10. Reload on update

An installed item whose code changes in place — a marketplace sync, a Pull or
Adopt of one of the user's marketplaces, any other move of the repository it lives in (the item
update, §9), a reinstall from the Marketplace, a rebuild through `installItem` —
is reloaded with `reloadItemPlugin(itemId)`:

1. `unloadItemPlugin` — `deactivate()`, then the whole ledger is released, and
   Node's module cache is purged of every module under the folder the code was
   **loaded from** (its plugin, and any module of the item it required, outside
   `plugin/` too). A `deactivate()` failure is logged and the update goes on;
2. `loadItemPlugin` — resolves the link to the item's real folder now and
   requires the entry from there, so the files on disk now are what load;
3. the hook sets register again; `plugins.json` already holds their order and
   enabled state.

**Why by real path, and why the purge keys on the recorded root.** Node
remembers what a path *resolved to* for the life of the process — in
`Module._pathCache`, in a per-parent relative-resolve cache, and in a private
realpath cache inside its CommonJS loader that no API clears. Requiring
`system/<id>/plugin/index.js` once pins that path to the folder the link pointed
at then. An item uninstalled and reinstalled from **another** folder (Role Play
from marketplace A, A removed, the same item from marketplace B) re-points the
link, but a require through it still resolved to A's file and returned A's
cached module: the old code ran, silently while A's folder existed and with
"file missing" errors against its own `__dirname` once it was deleted. So the
loader never requires through the link, and its ledger entry records the real
`root` it loaded from; the unload (and a failed load) purges that root, which
by then may no longer be where the link points. A service is not affected: each
start is a new `worker_threads` Worker with a loader of its own
(`tests/apps/item-plugin-reinstall-elsewhere.test.ts`).

A reload that fails leaves the plugin **unloaded** — never the old code half
running — records the failure as `during: "update"` for Settings → Hooks, and
rejects. The item stays installed: one typo must not uninstall a working item. A
**fresh** install whose plugin cannot load is not installed at all — the link is
removed (an item in the user's marketplace keeps its committed files, so a fixed rebuild with the
same id installs) — and its caller shows the cause
(`tests/apps/item-plugin-reload.test.ts`).

---

## 11. The agents an item brings

An item's agents arrive by the bundled-asset copy into `data/agents/<id>/`, with
BOS's provenance record beside each copy. An agent declared `visibility: item` is
never offered in the picker and can never be delegated to, while BOS can still
resolve it for its item's own runs; Settings → Agents labels it with its item.
Uninstall removes every copy the user did not edit and keeps the edited ones
(`keptAgents`). See [Sub-agents § Who sees which agent](../assistant/sub-agents-and-delegation.md#who-sees-which-agent-057).

**It runs only in its item's own conversations** (062 A-8): `startAssistantRun`
— behind `POST /api/assistant/runs` — refuses an agent of `visibility: item` in a
conversation its item (BOS's provenance record, `itemOfAgent`) does not own,
with a `403`: *"<id>" belongs to the item <Name> and runs only in that item's
own conversations*. It is what an item's tools (§18) rely on.

**Whose agent is it** is one question with one answer: `itemOfAgent(id)`
(`src/lib/agent/subagents/store.ts`) — the copy in `data/agents/<id>` whose
provenance names the item, matched by **exact id** (never `getAgent`'s name
match). An edited copy is still its item's; a user's own agent that declined the
item's copy is not. Delegation's refusal, the run start, `sdk.mcp` and an item
tool's scope all ask it.

**What the user allows it is the user's** (068). An item agent's folder holds
two things: the item's **definition** (`AGENT.md`, BOS's copy of the item's
file, hashed for provenance) and, once the user changed a permission in
Settings → Agents, the user's **overlay** — `data/agents/<id>/.permissions.json`,
per field (`tools`, `skills`, `mcp`, `deferredTools`) the ids the user
**added** to and **removed** from the item's defaults:

```json
{ "mcp": { "add": ["comfy-mcp"], "remove": [] }, "tools": { "add": [], "remove": ["file_write"] } }
```

- **One composition.** `resolveAgents()` in the agent store applies the overlay
  to the definition of the item copy that won resolution; `getAgent`, every
  list, the run's gate, the prompt, the MCP gateway and `sdk.mcp` read the
  effective lists through it. An update therefore merges by itself: a default
  the item adds is granted (unless the user removed it), one it drops goes
  (unless the user added it), and the user's choices stay.
- **One writer.** `saveAgentChange()` — behind `PATCH /api/assistant/agent` and
  `PATCH /api/subagents/:id` — sends a permission change of an item copy to the
  overlay and a CONTENT change (name, description, prompt, the default-prompt
  toggle) to `AGENT.md`, written from the definition, never from the effective
  agent. The user's own agents keep both in their `AGENT.md`.
- **Content vs permissions.** The overlay is excluded from the content hash
  (`AGENT_PERMISSIONS_FILE` in `src/os/asset-bookkeeping.ts`), so allowing a
  server is never "an edit": an update replaces the definition and keeps the
  overlay (`copyAsset` keeps it, for a conflict's *replace* too). Only a change
  to the agent's content is a keep-or-replace conflict. A permission change
  made before 068 lives in that copy's `AGENT.md` and is an edit, as it was
  (no migration, C-6).
- **A marketplace sync updates its items' agents at once** — `syncMarketplace`
  seeds every installed item whose files changed; before 068 the new `AGENT.md`
  arrived with the next restart. Its answer's `assets` lists any conflict or
  failure.
- **Uninstall and a dropped agent.** An uninstall removes an unedited copy with
  its overlay; a copy whose content the user edited is kept (057) and its
  overlay removed — what the user allowed goes with the item. An update that no
  longer ships an agent applies the same rule to that agent (the seed result's
  `removed` / `kept`).
- **A damaged overlay** fails closed for that agent only: `getAgent` and
  `sdk.mcp` throw `AgentPermissionsDamagedError` naming the file, Settings lists
  the agent on its item's defaults with the cause, every other agent is
  unaffected.
- **An older BOS** on the same data reads `AGENT.md` only: there the agent runs
  on its item's defaults — what the user allowed is missing (fewer), what they
  removed is back — and, since its hash counts the overlay, it calls the copy
  edited. Pinned across a real older checkout by
  `tests/agent/permissions-old-reader.test.ts`.

---

## 12. `sdk.conversations` — the item's own conversations

A conversation id of the form `app.<itemId>.<uuid>` names that item as its owner
(`ownerOf`, `src/os/chats-dir.ts`). Spec **059** made that mean something: the
transcript is stored under the item's own data directory
(`<canonical data>/app-data/<id>/conversations/`), never in `/Documents/Chats`,
so it appears in no chat list, no search, no export and no Files app view — and
its attachments go with it, so a private conversation's images are private too.

```js
const id = await sdk.conversations.create({ opening: { role: "assistant", content: "You awake…" } });
await sdk.conversations.seed(id, opening);     // only into an EMPTY conversation
const messages = await sdk.conversations.read(id);
const chats = await sdk.conversations.list();  // this item's own, metadata only
const removed = await sdk.conversations.truncate(id, fromMessageId, { ifRunning: "cancel" });
await sdk.conversations.editMessage(id, messageId, { content: "…" });
await sdk.conversations.patchMeta(id, { title: "Act One" });   // never `voice` — see below
await sdk.conversations.setVoice(id, { engine: "higgs-tts", id: "mira", params: { speed: 1.1 } }); // 066; null clears
const voice = await sdk.conversations.getVoice(id);             // { engine, id, params?, label, engineLabel } | null
await sdk.conversations.delete(id);            // takes its attachments with it

// Reply versions — swipes (064):
const turns = await sdk.conversations.alternatives(id);       // [{ turnId, versions: [{ id, messageIds }], activeIndex, switchable }]
const text = await sdk.conversations.readAlternative(id, turnId, alternativeId); // an inactive version's messages
const after = await sdk.conversations.switchAlternative(id, turnId, alternativeId); // the last turn only
await sdk.conversations.deleteAlternative(id, turnId, alternativeId);              // never a turn's last

// Registered while the plugin loads (factory or activate()), like a hook set:
sdk.conversations.onTruncate(async ({ conversationId, fromMessageId, removedIds, keptAs, alternativesRemoved }) => {
  if (!keptAs) await forgetRecordsFor(removedIds); // a Regenerate MOVED them: keep their state
  for (const gone of alternativesRemoved ?? []) await forgetRecordsFor(gone.messageIds);
});
sdk.conversations.onAlternatives(async (change) => {
  // { kind: "switched", conversationId, turnId, left: { alternativeId, messageIds, kept }, came: { alternativeId, messageIds } }
  // { kind: "deleted",  conversationId, turnId, deleted: { alternativeId, messageIds }, came? }
  if (change.kind === "switched") await restoreStateOf(change.came.messageIds);
});
```

**`onTruncate`** tells the item of every cut of one of its own conversations,
whatever made it: its own `truncate`, a **Regenerate** or an edit‑and‑resubmit
from its app (`POST /api/assistant/runs`), or `DELETE …/messages`.
`removedIds` lists every message removed, oldest first; `fromMessageId` is the
first of them. It is called once per cut, after the transcript is written and
**outside** the conversation's write queue — so the observer may read or edit
the conversation it was told about. It is awaited, within the hook time limit
(`RUN_HOOK_TIMEOUT_MS`), before the cut's caller continues: a Regenerate's new
reply starts after the old one's cleanup. A failure or a timeout never undoes
the cut; it is recorded as the item's last error ("… conversations.onTruncate
failed"), shown in Settings → Hooks on the item's hook sets (the newer of a
set's own last error and its item's — an item has no row of its own, so one
with no hook set has its failures logged only), and logged with its cause. It is not a hook
point: a cut is not a run, and every hook's context is one. BOS ends the
subscription on unload, from the item's ledger; registering after the plugin
has loaded is refused.

**Reply versions (064).** A Regenerate of one of the item's conversations —
from its app's `assistant:start-run` with a content‑less `editOfMessageId`, or
any other surface — keeps the reply it replaces as a version of the same turn.
`alternatives(id)` lists every turn with kept versions (ids only: how many,
which one the transcript holds — `activeIndex: null` when the current reply is
an error card or empty — and whether it can switch now); `readAlternative`
returns an inactive version's messages; `switchAlternative` makes one the last
turn's reply and `deleteAlternative` removes one (both answer the transcript
after it, and are refused while a run is active, for any turn but the last,
and — delete — for a turn's last version, each by name). Two additive fields
on **`onTruncate`**'s event: `keptAs: { turnId, alternativeId }` when the cut
reply was **moved** into the turn's versions rather than lost (a Regenerate),
so state kept for it should be kept too; `alternativesRemoved` lists kept
versions that went for good with the turns the cut removed. **`onAlternatives`**
hears every switch and deletion, once, with the ids of the reply that left and
the one that came in — so the item can restore the state that reply produced.
It is delivered exactly as `onTruncate` is (after the write, within the time
limit, failures on the plugin's status as "conversations.onAlternatives",
ended on unload). The one registry behind both is the store's
`onConversationChanged`; the iframe broker offers none of this (064 C‑5).

**A conversation's voice (066).** `setVoice` gives one of the item's
conversations a voice of its own — its replies are then spoken by that voice's
engine, whatever engine Settings → Voice uses, and its run is taught that
engine's cues. The voice is checked against its engine (installed, takes a voice,
lists the id, declares the params), each refusal by name; core stores its own label
snapshots. `voice` is a RESERVED key of the conversation file (beside
`alternatives`): `patchMeta({ voice })` and `create({ meta: { voice } })` are
refused naming `setVoice`, so there is no unchecked way in. The same setter is
behind the app's `__bos.voice.setConversationVoice` and BOS's own route — see
[voice mode](../features/voice-mode.md#a-voice-per-conversation-066).

It is a **binding, never a second way in**: every method calls the same store
functions BOS's own routes call, so the single-writer queue, the
throw-on-damage reads, the active-run refusals and the sanitize rules apply
identically. `sdk.data` still refuses the `conversations/` subtree — writing
those files directly would bypass exactly those guarantees.

Scoping is by construction: the item id comes from the loading plugin, so an
item cannot name another owner because it cannot supply one. Every method
rejects (never throws synchronously) on a conversation that is not its own.

**Everyone else is refused.** Every id-addressed entry point compares the
conversation's owner against who is asking: the five
`/api/assistant/conversations/[id]/*` routes (064 added `…/alternatives`, 066 `…/voice`), `POST /api/assistant/runs`,
`/api/subagents/delegate`, the five `/api/assistant/runs/[runId]/*` routes and
the conversation-review tools. A non-owner gets a **403 that says so**, never a
404 — reporting a refusal as absence would make a permissions bug look like data
loss. The asker's identity comes from the parent-frame broker's `x-bos-app`
header, which only same-origin code can set; an opaque-origin app cannot reach
these routes at all, which is why the broker exists.

Runs follow: an app-owned run is absent from `GET /api/assistant/runs?all=1`, so
the desktop's running dot and "Background run finished" toast never see it.

## 13. One uninstall

`uninstallItem(itemId, { deleteData? })` (`src/system/items/uninstall.ts`) is
behind every uninstall button and tool — the Marketplace's and Settings → Apps'
Uninstall buttons (`POST /api/marketplace {op: "uninstall-item", deleteData?}`),
Settings → Apps' Purge (`DELETE /api/apps?id=…&purge=1`), and the agent's
`app_uninstall` (`DELETE /api/apps?id=…`); the route also accepts `&deleteData=1`. It works from
the facets actually installed (the one scan), so it still works after the
marketplace was removed. In order:

1. the method pack, if the item registered one;
2. the plugin: its load-failure record is cleared and it is unloaded — the whole
   ledger, hook sets included, and every module of its code is dropped from
   Node's cache (§10). A `deactivate()` failure is a warning, the plugin is
   gone either way; then its event ring is dropped;
3. the service, stopped and unregistered (`removeServiceFacet` — it leaves the
   link to step 6); a failure to stop it is a warning;
4. (the app has nothing of its own: it is served through the item link);
5. the consent is revoked and the app's grants (`system/config/<id>/capabilities.json`)
   removed — a reinstall decides them again;
6. the item link is removed, with its skill links and every agent copy the user
   did not edit (the edited ones come back as `keptAgents`);
7. only with `deleteData`: `app-data/<id>/` and the legacy `app-storage/<id>.json`
   mirror. A failure is a warning naming the path — the uninstall itself is
   complete.

It returns `{ warnings, keptAgents }`. `purgeItem` uninstalls the user's own item
the same way and then deletes its `items/<id>/` folder from the marketplace it lives in and commits.
`plugins.json` is left alone, so a reinstall comes back in the same order and
state.

The confirmation is one dialog, `src/components/apps/UninstallItemDialog.tsx`, used
by every Uninstall button in Settings → Apps and the Marketplace. It names what
goes, from the item's facets (`GET /api/items`, which also reports `hasData` and
how many agents the item brought), offers **Also delete <name>'s data** (off by
default, shown only when the item has data), keeps a failure in the dialog with
its cause, and hands the warnings and kept agents back to the page
(`tests/apps/uninstall-item.test.ts`).

---

## 14. `sdk.llm` — one model call (060)

```js
const { text, request, dropped } = await sdk.llm.complete({
  prompt: "Name this scene in four words.",
  system: "You name scenes.",          // optional
  sampling: { temperature: 0.4 },      // the rules of 060 §3.6
  maxTokens: 64,
  signal,                              // the caller's abort
});
```

A **binding** over the one model call (`callModel`), not a second way to reach
a provider: an item's request obeys the same sampling filter, the same
continuation rules and the same streaming requirement as BOS's own.

Two omissions are as much the point as what it offers:

- **It cannot select a model.** BOS's LLM server keeps one model resident;
  a request naming another evicts the chat model mid-stream, so a user watching
  a reply appear sees it stop. The parameter does not exist rather than being
  documented as discouraged (ADR-7).
- **With no provider configured it rejects**, naming what is missing. Nothing
  in `src/` short-circuits a model call when no provider is set — the clients
  send the api key `"MISSING"` — so the honest answer is a named rejection and
  not a request to whatever host the defaults point at.

`request` is the same `ModelRequestRecord` BOS's own observers receive — the
body **as sent** — and `dropped` names the sampling parameters this provider
does not accept, so an item can see why a setting had no effect. Neither ever
carries a credential: the key lives in the transport, never in a body.

## 15. `sdk.embeddings` — vectors with BOS's embeddings model (065)

```js
// plugin/bos-plugin.json: { "id": "role-play", …, "uses": ["embeddings"] }
const { vectors, model, dimensions } = await sdk.embeddings.embed(texts, { signal });
```

A **binding** over BOS's one embeddings call (`embedTexts`,
`src/lib/agent/embeddings/`) — the same function memory search and the provider
test use — with the provider and model the user configured in **Settings → AI
Provider → Embeddings → Model**. There is no model parameter, for `sdk.llm`'s reason
(§14).

- **Results.** One vector per text, in input order; `model` is the configured
  embedding model id (not the server's echo); `dimensions` their length. An empty
  list sends nothing and answers `{ vectors: [], model, dimensions: 0 }` — after
  checking the configuration, so "not configured" is reported either way.
- **Batches.** Any number of texts, sent **64 per request, in order, one request
  at a time**; a failing batch fails the whole call (earlier vectors are dropped:
  a short list would misalign with your texts). Pass all your texts in **one**
  call rather than one call per text.
- **Errors, by `err.name`** — a CommonJS plugin cannot `instanceof` BOS's classes:

  | `name` | When | Carries |
  |---|---|---|
  | `ItemUseRefusedError` | the manifest does not declare `"uses": ["embeddings"]`; nothing is sent | — |
  | `EmbeddingsNotConfiguredError` | no embedding model; an Anthropic provider with no embeddings base URL; a model with neither base URL nor key | `reason` |
  | `EmbeddingsRequestError` | the provider failed — `http` (its status and own message), `unreachable`, `timeout` (60 s per request), `malformed` (wrong count, an `index` out of position, not numbers, a changed dimension) | `kind`, `status?`, `batch: { index, of }` |
  | `AbortError` | your `signal` fired; no later batch is sent | — |

  A failure is never an empty result: "no similar passages" and "the request
  failed" are different answers.
- **Store vectors yourself** (`sdk.data`, §4) **with `model` and `dimensions`**,
  and re-embed when a call reports a different `model`: a vector is only
  comparable with vectors from the model that made it. Core keeps no index for
  items and computes no similarity (FR-008, C-1).
- **Logged.** Each call is one `agent.embeddings` line — `caller: "item:<id>"`,
  the model, the count, batches, duration and outcome; never the texts. The
  request carries `X-Correlation-Id: item:<id>`.

**The one-model server.** BOS's LLM host keeps **one** model resident. If the
embeddings model is served by the same server as the chat model, an embeddings
request makes it load the embeddings model and **evict the chat model** — a reply
streaming at that moment stops. Core does not schedule around runs (FR-010, C-4):
the timing is yours. Embed **before a reply starts or after it ends** — Role Play
recalls before its reply and indexes after its speech — and batch your texts into
one call.

## 16. Hook classes, and what a failure does (060)

Each hook point has a **class** (`HOOK_CLASSES`, `src/lib/assistant/hooks.ts`),
and the class decides what its failure does — see
[Plugin pipeline §1](plugin-pipeline.md#1-what-a-plugin-can-do) for the table.
The **preparer** (067) is `prepareTurn`: every set's runs, in set order, one at
a time, before anything composes the prompt; its failure or timeout fails the
run, and no later set prepares.
The three provider hooks an item may declare are `composeSystemPrompt`,
`runOptions` and `compact`. For each, **at most one set per scope**; two is
refused at selection, naming both, and Settings → Hooks shows the clash on both
rows.

`compact` is the one provider with a **default implementation**: BOS's own
compactor is registered as a default rather than sitting behind an `if`, so an
item's compactor failing or being uninstalled mid-run falls back to BOS's and
the run finishes. The failure is still reported — falling back is not
swallowing. An item's compactor that **declines** — returns `undefined` — is served by
BOS's too (067 A-1).

**A run failed by an item's hook** — a provider's or a preparer's — carries
`run_finished.failure = { kind: "hook", set: "<itemId>:<setId>", hook, cause,
timedOutAfterMs? }` beside the `error` sentence (067 FR-004). The item's app
hears it through the assistant broker like every run event, shows `cause` in its
own words, and knows the failure is its own by the set's `<itemId>:` prefix;
its `onRunFinished` gets the same `failure` in its summary.

**Every hook gets `ctx.signal`** (067): aborted when the run is stopped or the
invocation's limit passes. Pass it on; a hook that ignores it cannot hold a
stopped run, and is reported in Settings → Hooks when it settles anyway
([Plugin pipeline §1](plugin-pipeline.md#1-what-a-plugin-can-do)).

A set may also declare, without a hook:

```js
sdk.registerHooks({ id: "turn", cueReplay: { suppress: ["state"] }, hooks: { … } });
```

Declarative because there is nothing to decide per turn. It is a **view**: the
stored message keeps every cue, so switching the set off restores them with no
migration.

## 17. `sdk.mcp` — MCP tools, as one of the item's own agents (062)

```js
// plugin/bos-plugin.json: { "id": "role-play", …, "uses": ["embeddings", "mcp"] }
const servers = await sdk.mcp.servers({ as: "character-designer" });   // [{ name, description?, transport }]
const tools = await sdk.mcp.listTools("comfy", { as: "character-designer" }); // [{ name, description?, inputSchema }]
const result = await sdk.mcp.callTool("comfy", "run_workflow", args, {
  as: "character-designer", signal, onProgress: (p) => …, timeoutMs: 15 * 60_000,
}); // the raw CallToolResult — isError and structuredContent as the server sent them
```

A **binding** over the gateway's one call policy (`callServerToolRaw`,
[MCP](../mcp/mcp.md)) — never a second MCP client: the allow-list, the argument
validation, the stdio session, the log are the gateway's
(`src/lib/bos-plugins/item-mcp.ts`). Checked per call, before anything reaches a
server:

1. the plugin declares `"uses": ["mcp"]` — else `ItemUseRefusedError`;
2. **`as` is one of the item's own agents** (`itemOfAgent`, §11) — else
   `McpCallRefusedError` `not-its-agent`, naming its agents. There is no
   item-level grant: the agent's **MCP list in Settings → Agents** decides which
   servers it reaches (C-1);
3. **that agent has an MCP list** (C-5). An agent with no list reaches
   **nothing** until the user allows it a server — the one allow-list rule
   (072), the same for BOS's own agents: `servers()` answers `[]`, `listTools`
   and `callTool` refuse `no-servers-allowed`, naming the agent and
   *allow a server for it in Settings → Agents*. The agent's own runs read it
   the same way (the gateway, its `mcp_*` tools, its prompt's MCP block — one
   rule, `listPermits` in `src/lib/agent/agent-permissions.ts`).

The list is the agent's **effective** one: what the item ships with what the
user allowed in Settings → Agents, which lives in the agent's overlay (§11) and
so survives the item's updates. To send the user there, an app calls
`__bos.settings.open({ tab: "assistant", item: "<agent id>", section: "mcp" })`
([Apps guide](../guides/apps.md)) — no capability needed.

- **Errors, by `err.name`:** `ItemUseRefusedError`; `McpCallRefusedError`
  (`reason`: `not-its-agent`, `no-servers-allowed`, `unknown-agent`,
  `no-such-server`, `not-allowed`; `agentId`, `server?`); `McpCallFailedError`
  (`kind`: `connect`, `unknown-tool`, `invalid-arguments`, `timeout`,
  `server-exited`, `call`; `server`, `tool?`); your signal's `AbortError` —
  after the server was told to cancel; `TypeError` for a bad option. A tool that
  ran and failed is **not** an error: it is the result, `isError: true`.
- **`timeoutMs`**: per request, reset by each progress notification; default
  280 s; a positive whole number of ms, no ceiling — your `signal` stops the call.
- **`servers()` never carries a credential** — no `apiKey`, `headers` or `env`.
- **A stdio server is one live process**, shared with every other caller and
  kept 5 minutes after its last call; it now keeps state between calls.
- **Logged** by the gateway: `caller: "item:<id>"`, `agentId`, server, tool,
  outcome — never the arguments.

## 18. `sdk.registerTool` — tools for the item's own agents (062)

```js
module.exports = (sdk) => ({ activate: async () => {
  await sdk.registerTool({
    name: "roleplay_sheet_edit",
    description: "Edit the character sheet of this designer conversation.",
    inputSchema: { type: "object", properties: { field: { type: "string" } }, required: ["field"] },
    group: { id: "roleplay-studio", name: "Character studio", description: "The designer's tools." },
    parallelSafe: false,
  }, async (input, ctx) => {
    // ctx: { signal, onEvent, conversationId, agentId, runId } — frozen
    ctx.onEvent({ type: "progress", step: 1 });   // shown, and resets the call's idle timeout
    return "done";                                // a string, or anything JSON can carry
  });
} });
```

- **In the one tool bridge** (`src/lib/agent/tool-bridge.ts` — services' tools
  too, [services §15](../apps/services.md)), answered by your handler **in
  process**. No declaration in `uses` is needed (C-4).
- **While the plugin loads only** (factory or `activate()`), like a hook set;
  later it is refused naming *while the plugin loads*. The returned promise
  rejects with `ToolRegistrationRefusedError` on a refusal, and the loader
  fails the load on it — even if you never awaited it.
- **Names are unique across BOS** — a built-in's, a capability's, a service's or
  another item's name is refused, naming its holder; so is a name outside
  `^[A-Za-z0-9_-]{1,64}$`, a group id of BOS's, or a group id another owner
  declared differently. The group is declared in full in each call; one shared
  declaration is shared.
- **Scope** (C-3): offered and callable only to **the item's own agents, in the
  item's own conversations**, and only when the agent's tool list grants it
  (`tools:` in its `AGENT.md`). One rule, `itemToolScope`
  (`src/lib/assistant/item-tool-scope.ts`), read by the run's gate — what the
  model is offered, what it may run, what `find_tools` lists — and asked again
  by the bridge before your handler runs. A delegation from your agent never
  holds your tools.
- **The context** is the call's: `signal` aborts when the run stops, when the
  call's idle timeout passes, or when your item unloads; `onEvent` reports
  progress (a `tool_progress` run event) and re-arms the timeout.
- **The time budget is the run's** — Settings → Tools' tool timeout (600 s by
  default), reset by every `onEvent` — not the 30 s a service's worker call gets.
- **Input** is validated against `inputSchema` before your handler runs; a
  refusal, or your handler's throw, reaches the model in-band as
  `Error: <tool>: …` and the run goes on.
- **Unload** stops a running call (its in-band error names the unload; its
  signal aborts), and the ledger takes tool, capability and group away.
- **On the time limit, the model is told your call was stopped.** BOS holds
  your tool to the contract that it ends when `ctx.signal` aborts, so when the
  idle timeout fires it tells the model *no result within <n>s (Settings → Tools
  → Tool call timeout), so BOS stopped the call — it was cancelled and does not
  continue; do not retry it automatically* — not that it may still be running
  ([actions & tools](../assistant/actions-and-tools.md#a-server-tools-time-limit)).
  That is only true if your handler makes it true: cancel what it started (a
  job, a request) on abort, and write nothing after it.
- **Honour `ctx.signal`.** A handler that goes on after its stop cannot hold the
  run, but when it settles anyway it is reported — *tool <name> settled after
  its call was stopped — it does not honour ctx.signal* — as your item's last
  error, in Settings → Hooks on your hook sets (§12), and under
  `bos-plugin.<id>` in the log.
- **No images to the model**: a tool answers text; show images in your app.
- Settings → Agents offers your tools on your agents only; Settings → Tools
  labels the group "from item".
