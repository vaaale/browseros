# Service Daemons

Services are long-running background worker threads (WebSocket servers, pollers,
daemons) that install and manage like marketplace items but run continuously in
the same Node.js process as BOS. Spec: `user-specs/002-service-daemons`.

Related reading: [Architecture overview](../architecture-overview.md) ·
[Repository & data layout](../repository-and-data-layout.md) ·
[API reference](../api-reference.md) · [Plugin pipeline](../plugins/plugin-pipeline.md) ·
[Item plugins](../plugins/item-plugins.md) (an item's run hooks, §8).

---

## 1. When to build a service vs. an app

- **Built-in/installed app** — a UI surface the user opens and interacts with directly.
- **Service** — a background process the user starts once and mostly ignores; it
  exposes a port (or does polling/IPC work) that something else — an app, a script,
  the assistant — talks to. A service item MAY also bundle an `app/` (a thin UI
  that talks to its own service, e.g. the Terminal), but the service itself has no
  window.

If you just need OS state or a settings panel, don't build a service — use a
[built-in app](../guides/apps.md) or a [Settings tab](../configuration/configuration-system.md).

---

## 2. Item directory structure

Every service item — whether it lives in one of the user's own marketplaces
(`user-marketplaces/<m>/`, GitFS repos), is marketplace-sourced, or authored by
hand — is a self-contained folder:

```
<item-id>/
├── services/
│   ├── service.json     # required — the manifest (see §3)
│   └── index.js         # required — the entry file named in service.json's `entry`
├── config/               # required (may be empty) — default config file(s)
│   └── <item-id>.json    # e.g. { "port": 3001, "host": "127.0.0.1" }
├── app/                  # optional — a bundled iframe UI (index.html)
├── spec/                 # optional — an adoptable spec template
├── doc/                  # optional — markdown surfaced in the Docs app
└── plugin/               # optional — server code BOS loads in-process (bos-plugin.json; see §8)
```

`config/` must always exist (even empty) — installation fails otherwise.
`app/`, `spec/`, `doc/`, `plugin/` are all optional and skipped silently when absent.

---

## 3. The `service.json` manifest

```json
{
  "id": "terminal",
  "name": "Terminal Service",
  "version": "1.0.0",
  "description": "WebSocket-based terminal service for shell access",
  "entry": "index.js",
  "configSchema": {
    "type": "object",
    "properties": {
      "port": { "type": "number", "default": 0, "description": "WebSocket port — 0 lets the OS assign one automatically (recommended, see below)" },
      "shell": { "type": "string", "default": "/bin/bash", "description": "Shell executable" }
    }
  },
  "dependencies": [],
  "settingsRegistration": {
    "label": "Terminal",
    "icon": "terminal",
    "order": 100,
    "configApp": "terminal-config"
  }
}
```

| Field | Required | Notes |
|---|---|---|
| `id` | yes | Must match the item's directory name — `installService()` rejects a mismatch. |
| `name`, `version` | yes | Free-form. |
| `entry` | yes | Path to the worker script, relative to `services/`. |
| `configSchema` | no | JSON Schema rendered by `ServiceConfigPanel`; also validated at install time. |
| `secretFields` | no | Keys of `<id>.json` (the file `configSchema` describes) whose values are secrets — a token, a password. Like an item settings panel's `secretFields`: answered blank by `GET`/`PATCH /api/services/<id>/config` (with `secretsSet` saying one is stored), drawn as a write-only field, kept by a blank save, and redacted from the log wherever the value appears (central logging FR-005a). An app that needs the secret asks its own service for what it needs, never the config. |
| `dependencies` | no | Array of other service ids that should start first (advisory, not blocking — see §7). |
| `settingsRegistration` | no | Metadata only today — `configApp` is not yet wired to a real component lookup. |
| `deploymentMode` | no | `"default"` (implicit) or `"tools"` — opts the service into exposing native assistant tools. See §15. |

### Choosing a port — default to `0`, always

**Default any configurable port in `configSchema` to `0`, not a fixed number.**
`0` means "the OS assigns a free ephemeral port" — `ServiceManager.ts` skips
its pre-start port check entirely for `0` and lets the worker's own
`http`/`ws` server bind whatever the OS hands back, then reports it via the
`bound` IPC message (below) into `runtime.json`. The OS's ephemeral range
(~32768-60999 on Linux) sits far above any port BOS itself ever uses, so `0`
is always safe — no explicit "avoid this range" logic is needed for it to
work correctly.

**A fixed, non-zero default is a real landmine, not a hypothetical:** the
Terminal service originally shipped with `"port": 3001` as its default — which
is the *first slot* of the Supervisor's own preview-worktree pool
(`BASE_PORT+1` through `BASE_PORT+POOL_SIZE`, i.e. **3001-3020** by default —
see §11). Any Dokploy/Bastion deployment building a feature-branch preview
while Terminal (or any other service defaulting into that range) is running
risks the preview allocator handing out a port the service already owns,
which then fails the preview build with a real `EADDRINUSE`. This wasn't a
one-off mistake either: BOS's own `probeOnce()` (the allocator's collision
check) only sent a plain HTTP GET — a raw TCP/WebSocket-only listener like
Terminal's accepts the connection but never answers HTTP, so the probe
mis-read "occupied" as "free." Both sides of this incident are now fixed
(Terminal's shipped default is `0`; `probeOnce()` now also tracks the raw TCP
`connect` event, not just an HTTP response), but the general lesson still
applies to any NEW service you write: **never give a configurable port a
fixed non-zero default.**

BOS's own reserved ports, which `src/core/service/PortChecker.ts`'s
`checkPortReservedByBos()` checks a fixed, non-zero configured port against
before ever spawning the worker (refusing to start with a clear, Settings-UI-
visible error if it collides, rather than failing silently or crashing):

| Deployment | Reserved | Source |
|---|---|---|
| Plain `npm run dev` | `3000` (Next.js's own port) | no Supervisor in front, so this is the only reservation |
| Supervisor-fronted (Dokploy, self-hosted Docker, Bastion) | The Supervisor's public port (`BOS_PUBLIC_PORT`, default `8080`, `8090` under Bastion) **+** the base-branch port and its preview pool (`BOS_PORT_BASE`..`BOS_PORT_BASE+BOS_PORT_POOL_SIZE`, default `3000-3020`) | `tools/supervisor/supervisor.mjs`'s `PUBLIC_PORT`/`BASE_PORT`/`POOL_SIZE` |

If you must use a fixed port for a real reason (rare — e.g. a protocol that
hardcodes a well-known port on the client side), document why in the item's
own `doc/`, and expect BOS to refuse to start the service if that port falls
inside the table above.

Validation lives in `src/core/service/manifestValidator.ts`:
`validateManifest()` (structural — required fields, self-dependency check, entry
existence if `itemDir` is passed) and `validateManifestAtStart()` (CH-011 —
entry **presence** only).

**Neither one loads your entry.** `validateManifestAtStart` used to `import()` it
from the main thread to catch load-time errors early; that ran an installed
item's code inside BrowserOS's own process, and an item whose entry began
`if (!parentPort) process.exit(0)` — a guard written for exactly that import —
ended the BOS process with it. Your entry is loaded **once**, by the real worker
`ServiceManager.start()` spawns, where `parentPort` and `workerData` are both
present; a module that throws at load surfaces there instead.

---

## 4. Install: symlink mapping

Installing a service (`src/system/marketplace/install/serviceInstaller.ts` +
`symlinkManager.ts`) does NOT copy the item anywhere — it creates ONE symlink
into wherever the item already lives (`dataDir()/user-marketplaces/<m>/items/<id>/` or a
marketplace clone) and seeds that item's config:

```
dataDir()/system/<id>                 -> <itemPath>            (the whole item)
dataDir()/system/config/<id>/         =  a REAL directory, seeded from <itemPath>/config
```

Facets are then reached *through* that one link — `<id>/services/service.json`,
`<id>/app/`, `<id>/plugin/bos-plugin.json`, `<id>/spec/`, `<id>/docs/`,
`<id>/method/method.json` — found by the shared depth-2 scanner's facet reader
(`readItemFacets`, `src/system/items/installed.ts`). Before 035 there
were up to six symlinks per item, two of which (`specs/external-specs/<id>`,
`docs/external-docs/<id>`) had no readers at all.

`isInstalled(id)` is defined as "the `system/<id>` symlink exists."
Installation is atomic: if any step fails (bad manifest, id mismatch), the link is
removed again (`installItemLink()` / the installer's try/catch).

Config is the single copy that install performs, because it is mutable **state**:
BOS writes the service's `runtime.json` into it while the service is bound, and
stores capability grants there. Install copies the item's `config/` defaults —
every file except a `runtime.json`, which an item must never ship (see "Config
vs. runtime state" below). It must never live inside a read-only marketplace clone. It also
survives uninstall, so a reinstall keeps the user's settings — all but the app's
grants (`capabilities.json`), which the uninstall removes with the item's
consent, and which a reinstall decides again.

Uninstalling reverses this, and only one function does it: `uninstallItem`
(`src/system/items/uninstall.ts`), behind every uninstall button and tool. Its
service step, `removeServiceFacet` (`serviceInstaller.ts`), stops the service if
running and unregisters it and its tools; the symlink goes later, with the item's,
after its plugin is unloaded, its consent revoked and its app's grants removed
([Item plugins §13](../plugins/item-plugins.md#13-one-uninstall)). There is no
uninstall of a service alone — `DELETE /api/services` was one, and it left the
item's plugin running and its consent on record. **Uninstall never deletes the item's
source.** `dataDir()/user-marketplaces/<m>/items/<id>/` is in one of the user's own
GitFS repos (the exact same concept as `user-specs/` — BOS never populates or
deletes item content there), so install/uninstall are purely a matter of
creating/removing symlinks into whatever is already there. A marketplace
clone under `dataDir()/marketplace/<mktId>/items/<id>/` is equally untouched
by uninstall, regardless of which path the item was originally installed
from.

### Where an item can come from

| Source | How it gets there | Discovered from |
|---|---|---|
| **One of the user's own marketplaces** | The user adds the marketplace (Settings → Repositories, the setup wizard — clone or create), or the assistant builds the item into it (`app_build`, `app_install`) | `dataDir()/user-marketplaces/<m>/items/<id>/` |
| **A registered marketplace** | `installMarketplaceService(marketplaceId, itemId)` (`src/lib/marketplace/client.ts`) symlinks the item at `data/system/<id>` — nothing is copied (035) — then calls `installService()` | Marketplace clone at `dataDir()/marketplace/<mktId>/items/<itemId>/` |
| **Hand-authored** | Place the folder directly under `items/<id>/` of one of the user's marketplaces | Same |

`ServiceRegistry.discoverServices()` scans every one of the user's marketplaces
(through the one resolver, `listWritableMarketplaces`) and
`marketplace/<id>/items/` for a `services/service.json` — that's how an item
shows up in **source state** (installable) before it's ever installed.

> **Each of the user's marketplaces is itself a marketplace** — structurally
> identical to any registered clone: a root `marketplace.json` plus items under
> `items/<id>/` (`034-user-apps-marketplace-parity`). Its id is its folder name
> under `user-marketplaces/` (071) — a **location**, not the repo's identity; the
> displayed name comes from its own manifest. No id is special.
>
> BOS **maintains** each manifest (`reconcileLocalManifest(root, id)` in
> `src/lib/marketplace/client.ts`), reversing the earlier rule that it must never
> write into this repo. It writes only `marketplace.json`, only by **merge** —
> add newly discovered `items/` directories, prune vanished ones, never touch a
> field it did not author — and only when the serialized result differs from
> what's on disk, so a catalog read never dirties a repo the user may be tracking
> against a remote. Auto-discovery is preserved: dropping a folder into `items/`
> makes it installable with no manual manifest editing. The Marketplace app
> renders each as its own section marked *(yours)*, listed first, with
> `app`/`services`/`spec` badges, same as any registered marketplace. A single
> **"Install"** button installs every facet an item offers in one click
> (`src/apps/marketplace/index.tsx`'s `installItem()`) — an item is one thing,
> even when it bundles both a service and an app. Each also shows up as its own
> row in Settings → Repositories (one GitFS instance per marketplace, its id the
> marketplace id, `src/lib/gitops/filesystems.ts`) — the user can inspect its
> history or push/pull a remote from there.

---

## 5. Registry: source vs. installed state

`src/core/service/ServiceRegistry.ts` is a `globalThis`-backed singleton (survives
Next.js dev-mode hot reload) that distinguishes:

- **Source state** — an item with a valid `services/service.json` under
  `user-marketplaces/<m>/items/` or `marketplace/<id>/items/`, discovered but not installed (no `data/system/<id>` link).
- **Installed state** — the `system/<id>` item symlink exists and the item has a `services/` facet; the service
  has full runtime state (`state`, `worker`, `restartCount`, `boundPort`/`boundHost`).

`getAllServices()` merges both; a service can appear in source state without
being installed. Registry events (`service:status:changed`, `service:bound`,
`service:unbound`, `service:crash`, `service:installed`, `service:uninstalled`) are buffered
(replay-on-subscribe, same pattern as the assistant's run-event stream) and
exposed over `GET /api/services/events` as NDJSON.

---

## 6. Lifecycle: worker threads + IPC

Services run as `worker_threads` — not child processes, not containers — with
`resourceLimits` (`maxOldGenerationSizeMb: 256`, `maxYoungGenerationSizeMb: 64`)
managed by `src/core/service/ServiceManager.ts`.

**Main → worker**: `{ type: "initialize", configDirPath, logsPath, serviceId }`,
`{ type: "dispose" }`, `{ type: "restart", reason }`, `{ type: "tool_call", payload }`
(only for a `deploymentMode: "tools"` service — see §15).

**Worker → main**: `{ type: "initialized" }`, `{ type: "bound", port, host }`,
`{ type: "error", message, stack? }`, `{ type: "disposed" }`,
`{ type: "log", level, message }`, `{ type: "crash", error, stack? }`,
`{ type: "tool_declare", payload }`, `{ type: "tool_result", payload }`,
`{ type: "tool_error", payload }` (§15).

Your worker script (the `entry` file) MUST:

```js
const { parentPort } = require("worker_threads");

// This file runs ONLY as a worker thread, so parentPort is always present.
// (BOS no longer import()s it from the main thread — see §3.) The `if` below
// is belt-and-braces, and if you keep one it must never do more than skip
// work: NEVER call process.exit() at module load. A real item shipped
// `if (!parentPort) process.exit(0)` and took the BrowserOS process with it
// the moment anything loaded the file outside a worker.
if (parentPort) {
  parentPort.on("message", async (msg) => {
    if (msg.type === "initialize") {
      // read msg.configDirPath + "/" + msg.serviceId + ".json", bind, etc.
      parentPort.postMessage({ type: "initialized" });
      parentPort.postMessage({ type: "bound", port, host }); // CH-005
    } else if (msg.type === "dispose") {
      // close everything
      parentPort.postMessage({ type: "disposed" });
    }
  });
}
```

See §12 below for a complete real example (WebSocket server + per-connection
shell via `child_process.spawn`).

**Config vs. runtime state**: user-editable values live in
`dataDir()/system/config/<id>/<name>.json` (any number of files, item-defined). The
service manager writes the *actual* bound port/host to a separate
`dataDir()/system/config/<id>/runtime.json` after the worker's `bound` message — this
keeps "what the user asked for" (e.g. `port: 0` for "assign me anything")
separate from "what actually happened." `GET /api/services/<id>/config`
returns both; `PATCH` only ever touches the named user config file (never
`runtime.json`, which is rejected as a reserved name).

**`runtime.json` exists only while the worker is bound.** The Supervisor
forwards the service's traffic to the port in it (§11), so a stale one routes a
client to a port nothing listens on — or one a BOS preview has since taken.
`ServiceManager` therefore removes it, together with the registry's
`boundPort`/`boundHost` (emitting `service:unbound`), whenever a start begins,
whenever the worker exits (stop, startup timeout, crash) and on every stop. An
absent file means "not bound": the Supervisor answers that with a refused
connection and `GET /api/services/<id>/config` with `runtime: null`.

**An item never ships a `runtime.json`.** Install does not seed one even if it
is there (`seedItemConfig`). Terminal shipped `{ "port": 3001 }` beside a
default of `3001`: BOS refused the port — it is in its own range — while the
seeded file kept forwarding every open of the app to it
(`ws upgrade to 127.0.0.1:3001/__supervisor/services/terminal/ws failed: ECONNREFUSED`).

**Crash recovery** (`src/core/service/CrashRecovery.ts`): exponential backoff
(`backoffMs * backoffMultiplier^(restartCount-1)`, defaults 1s/2s/4s/8s/16s),
`restartCount <= maxRestarts` (default 5) before giving up. Crash is detected via
the worker's own `crash` message OR the Worker object's `exit`(non-zero)/`error`
events — a worker that dies before ever sending `initialized` still triggers
recovery. Whichever of those arrives first is the crash: one worker emits
several (an uncaught throw, a heap-limit kill included, fires `error` and then
`exit`), and counting each spent two or three restart attempts on one death.

After the backoff, recovery calls `start()` with the service in `restarting`,
so `start()` does **not** refuse that state — it refuses only `running` and
`corrupted`, and a concurrent `start()` for the same service joins the one in
flight. A manual Start during the backoff takes over: `start()` cancels the
pending automatic restart, so exactly one worker comes up. (Refusing
`restarting` once meant no crashed service ever restarted on its own.)

**Timeouts**: startup/shutdown waits are configurable (`startupTimeout`/
`shutdownTimeout` on the start/stop API calls), default 30s; `0` disables
waiting. On timeout the worker is force-`terminate()`d and it's logged.

> **Gotcha:** `next dev`'s Turbopack bundler intercepts every literal `new
> Worker(...)` call site and tries to statically resolve its argument as a
> bundlable module. Since `entryPath` here is computed at runtime (a
> user-installed item's script, outside the bundle), this fails at runtime
> with `Cannot find module 'unknown'` — caught by the surrounding try/catch,
> so the service just silently stays `"stopped"` with no obvious error unless
> you check the logs. `/* webpackIgnore */`/`/* turbopackIgnore */` comments
> do **not** suppress this (unlike for `import()`/`require()`). `ServiceManager.ts`
> works around it by building the call via `new Function(...)` so the literal
> `new Worker(` text never appears for Turbopack's parser to see
> (`createNodeWorker`). This is invisible to the Playwright unit test suite,
> which runs in plain Node — always verify a worker actually reaches
> `"running"` via a live `npm run dev` + real API call, not just unit tests.
> See [Design heuristics](../design-heuristics.md).

---

## 7. Dependencies & startup order

`src/core/service/DependencyResolver.ts` topologically sorts `dependencies` from
each installed service's manifest. Failure handling is deliberately lenient
(CH-007): a missing/failed dependency is logged at `warn` and does **not** block
the rest of `startAll()` from proceeding — except that a dependent service is
skipped (crash-loop prevention, CH-003) if its declared dependency is not
currently `running`. Circular and missing dependencies are detected and logged,
never thrown. Self-dependencies are rejected at install time.

A dependent service discovers its dependency's actual binding by reading the
dependency's `dataDir()/system/config/<depId>/runtime.json` — not IPC, not a shared
registry call. No file means the dependency is not bound right now.

---

## 8. Run hooks come from the item's `plugin/` facet (the `hooks/` facet is retired)

There is no `hooks/` facet. It was detected by the shared scanner but nothing
ever consumed it, and the rename of the plugin pipeline to "hooks" it waited for
is not coming (057). The scanner's facet reader (`readItemFacets`,
`src/system/items/installed.ts`) no longer reports it, and `installItem` no
longer counts `hooks/*` files as a facet.

An item — a service item included — that wants to take part in the assistant's
runs ships a `plugin/` facet (`plugin/bos-plugin.json` + its entry), and its
plugin declares hook sets with `sdk.registerHooks({ id, scope?, hooks })` while it
loads. Each set is a plugin in the one registry (`<itemId>:<setId>`), switched on
at install after BOS's built-ins, scoped to the runs it declares, and listed in
Settings → Hooks. A plugin from a marketplace other than the user's own needs the
user's consent at install — and so does a service: `ServiceManager.startOnce`
refuses to start a marketplace item's service without it, and shows the service
stopped with the reason. See [Item plugins](../plugins/item-plugins.md) and
[Plugin pipeline §5](../plugins/plugin-pipeline.md#5-item-hook-sets).

---

## 9. Settings UI

Services have their own page, **Settings → Services** (they used to share
Settings → Plugins with the hook pipeline, FR-028):

- `src/components/apps/settings/ServicesPage.tsx` — the page: the service list on
  the left, the selected service's config or logs on the right.
- `ServicesTab.tsx` lists installed services, live-updated via
  `GET /api/services/events` (NDJSON, replay + tail).
- `ServiceCard.tsx` — Start/Stop/Restart buttons (gated by current state),
  Config/Logs buttons, and an "Open App" button (opens `/apps/<id>/`, served
  through the item's `data/system/<id>` item symlink; 404 if the item has no
  `app/`).
- `ServiceConfigPanel.tsx` — renders `configSchema`-driven fields per config
  file, auto-saves via `PATCH /api/services/<id>/config` (no Save button, FR-032),
  marking a field "Saved" only once the server stored it and saying why when it
  did not. A key in the manifest's `secretFields` is a password field drawn
  blank ("saved — type to replace" when one is stored). A configuration that
  cannot be loaded shows the server's reason (a damaged file names itself).
  A service that declares `settingsRegistration.configApp` gets its own page
  framed instead (`GET /api/services/<id>/config-app`); a marketplace item's
  page is answered with the opaque-origin sandbox CSP, so it cannot reach BOS's
  origin from Settings.
  Never read-only: a service's config is BOS-owned state, whatever the item's
  source (035 FR-004; `readOnly: false` is kept in the answer for the client).
- `ServiceLogViewer.tsx` — tails `dataDir()/logs/services/<id>.log`.

---

## 10. API routes

| Route | Methods | Purpose |
|---|---|---|
| `/api/services` | GET | List all (source + installed). Installing and uninstalling go through the item: `POST /api/marketplace` `install-item` / `uninstall-item` |
| `/api/services/[id]` | GET, POST | Detail (incl. `corruptedReason`); lifecycle action `{ action: "start"\|"stop"\|"restart", reason?, startupTimeout?, shutdownTimeout? }` |
| `/api/services/[id]/config` | GET, PATCH | List config files (`{ name, values, secretsSet }`, the manifest's `secretFields` masked by the one masking policy, `src/lib/config/mask.ts`) + `runtime.json` + `readOnly` + `secretFields`; auto-save patch `{ file, patch }` (rejects `file === "runtime"`; a blank secret keeps the stored value) answering `{ ok, values, secretsSet }`, masked. A config file or `runtime.json` that cannot be read, is not JSON or is not an object is a **500** naming it — never left out, and a PATCH never writes over it. Logic in `src/core/service/service-config.ts` |
| `/api/services/[id]/logs` | GET | Log file content |
| `/api/services/events` | GET | NDJSON `ServiceRegistryEvent` stream, `?since=<seq>` replay |

---

## 11. Reaching a service from outside the container (read this before designing any service with its own network port)

**A service's own network port is never directly reachable once BOS is
deployed behind a reverse proxy** (Traefik/nginx/etc. — e.g. Dokploy, or the
multi-user Bastion) — only the Supervisor's own public port
(`BOS_PUBLIC_PORT`, e.g. `8090`) is exposed/TLS-terminated there. This is true
for every deployment except plain local `npm run dev` with no Supervisor in
front, where direct `host:port` access happens to work because nothing sits
between the browser and the service.

**Do not conclude from this that the service needs to move inside Next.js**
(e.g. `src/middleware.ts`, an API route). Next.js's App Router only dispatches
a fixed, standard set of HTTP methods — it cannot express a protocol like
WebDAV's `PROPFIND`/`MKCOL`/`COPY`/`MOVE` at all. The fix is not "run inside
Next.js instead of as a service"; it's "reach the service's own port through
the Supervisor," which already forwards arbitrary methods/paths untouched.

**There is no mechanism anywhere in BOS where a service is exposed WITHOUT
binding a real port.** Every worker-thread service that handles network
requests binds an actual TCP port and reports it via the `{ type: "bound",
port, host }` IPC message (§6) — that bound port is the only thing the
Supervisor has to forward to; there is no alternate "portless" or
"path-proxy" routing that hands a raw request straight to a worker without it
owning a listening socket. If you (or a design you're revising, or a
correction someone else asked you to apply) ever concludes a service "doesn't
need to bind a port" or "is exposed entirely via proxy with no port," that
conclusion is wrong, not a simplification — go re-read this section and §6
before writing it down.

### The mechanism

The Supervisor (`tools/supervisor/supervisor.mjs`) is the one process bound to
the public port in every Docker/Bastion deployment, so it's the layer that can
proxy through to a service's actual (dynamically-assigned) port — resolved
per-request from the pinned version's own
`dataDir()/system/config/<id>/runtime.json` (written by `ServiceManager.ts`
after the service's `bound` IPC message), so a preview's own services are
reached, not always base's:

- **WebSocket traffic** (e.g. Terminal's shell socket) — handled on the
  `server.on("upgrade", ...)` event; `proxyServiceUpgrade()` matches
  `/__supervisor/services/<id>/ws` and forwards the upgrade handshake.
- **Plain HTTP traffic** (anything else — including non-standard methods a
  Next.js route handler can't express) — handled on the regular request path;
  `proxyServiceHttp()` matches `/__supervisor/services/<id>(/...)` and
  forwards the request as-is (method, headers, body, and the remainder of the
  path after the `<id>` segment) to `127.0.0.1:<port>`. **Every answer comes
  back sandboxed**: `Content-Security-Policy: sandbox allow-scripts allow-forms
  allow-popups` (beside any CSP the service sent itself) and `nosniff`
  (`tools/supervisor/lib/service-sandbox.mjs`, held equal to
  `src/os/app-sandbox.ts` by `tests/supervisor/service-sandbox-tokens.test.ts`).
  The path is BOS's own origin, and a service serves what it serves — the WebDAV
  mount answers a VFS `.html` as `text/html` — so a link to one ran it as BOS.
  A service's clients (a WebDAV mount, an app's `fetch`, `services.call`) are
  unaffected; a page of a service's own, opened at this path in a tab, runs in
  an opaque origin. An app's UI belongs at `/apps/<id>/`.

Both are exposed to the client the same way: `GET /api/services/<id>/config`
(`src/app/api/services/[id]/config/route.ts`) returns `wsPath` and `httpPath`
fields whenever `supervisorEnabled()` is true (both `null` under plain
`npm run dev`, where the client should fall back to direct `host:port`):

```json
{ "wsPath": "/__supervisor/services/<id>/ws",
  "httpPath": "/__supervisor/services/<id>/" }
```

(`<service-id>` is a placeholder for illustration only — substitute the real
`service.json` id, e.g. `terminal`. Never copy a literal example id from this
doc into a real design as if it were a fixed, meaningful path segment.)

Client pattern — prefer the server-provided path when present, fall back to
direct `host:port` only when it's absent:

```js
const wsUrl = data.wsPath
  ? `${wsScheme}//${location.host}${data.wsPath}`
  : `${wsScheme}//${location.hostname}:${runtime.port}`;

const httpBaseUrl = data.httpPath
  ? `${location.origin}${data.httpPath}`
  : `${location.protocol}//${location.hostname}:${runtime.port}/`;
```

**From an installed app, don't write this yourself — use the broker.** The
pattern above is what `window.__bos.services.connect(id)` (WebSocket) and
`window.__bos.services.call(id, path)` (HTTP) resolve to, in
`src/components/apps/service-endpoint.ts`. A `marketplace`-origin app runs in
an opaque-origin sandbox, and a socket it opens itself reaches the Supervisor
WITHOUT the user's session cookie — behind Bastion that is a 401 (see §14).

**Any new service with its own network port — WebSocket or plain HTTP — must
follow this `wsPath`/`httpPath`-if-present-else-direct-port pattern.** Never
hardcode or guess a public URL for a service (e.g. assuming a specific reverse
proxy path exists without checking this doc/code) — that produces a URL that
looks plausible and passes typecheck but 404s for real users.

### The three deployment scenarios, spelled out literally

A design/mockup that shows the user a connection URL (e.g. a WebDAV client's
"server address" field) must describe ALL THREE of these — not just whichever
one you tested against — since which one applies is a deployment fact, not a
choice the service gets to make:

| Scenario | Client-facing HTTP base URL | Where it comes from |
|---|---|---|
| **Multi-user Bastion** (reverse-proxied, e.g. production) | `https://<external-hostname>/__supervisor/services/<service-id>/` | `<external-hostname>` is whatever domain the operator's own reverse proxy (Traefik/nginx/Bastion) terminates TLS on and forwards to the container's `BOS_PUBLIC_PORT` (`8090`, set by `bastion/src/docker.ts`) — that internal port is never itself part of the client-facing URL; the operator's front door decides the externally visible host/port (typically standard `443`). |
| **Supervisor only, no Bastion** (e.g. a single-user Docker/Dokploy deployment fronted directly by the Supervisor) | `http://<hostname>:<public-port>/__supervisor/services/<service-id>/` | `<public-port>` is `BOS_PUBLIC_PORT` if the operator set it (Bastion-style deployments set `8090`), otherwise the Supervisor's own code default, **`8080`** (`tools/supervisor/supervisor.mjs`'s `PUBLIC_PORT = process.env.BOS_PUBLIC_PORT \|\| 8080`) — always confirm which one a given deployment actually set rather than assuming either number. |
| **Standalone, no Supervisor at all** (plain `npm run dev`/`next start`) | `http://localhost:<runtime-port>/` | `wsPath`/`httpPath` are both `null` here (`supervisorEnabled()` is false), so the client falls back to `location.hostname:runtime.port` — `<runtime-port>` is whatever the OS assigned this run (e.g. `http://localhost:44231/`, illustrative only), read from `GET /api/services/<id>/config`'s `runtime.port` field. **This is never a fixed number** — a service defaulting its port to `0` (as it should — see §3) gets a different OS-assigned port every restart; don't write a specific port into a mockup or design as if it were stable. |

### Multi-user (Bastion) auth composes for free — IF your token is registered

In a Bastion deployment, a non-browser client (a WebDAV client, `curl`, etc.)
can't hold a session cookie. Bastion's headless Basic-auth credential routing
(034-secrets-authentication, `bastion/src/proxy.ts`) already handles this: it
resolves the presented secret to a specific user's container and rewrites the
request to a `Bearer` credential before forwarding — by the time the request
reaches the Supervisor, it's already routed to the right user.

**This only works if your service's token was minted via `createSecret()`**
(`src/lib/secrets/service-secrets.ts`), because that's the ONLY thing that
writes the companion `credentials-index.json` entry Bastion's routing
consults. A service that hand-rolls its own token generation/hashing
entirely in worker-thread code — which used to be this doc's own
recommendation, since a worker thread can't `import` `service-secrets.ts`
directly — never registers anything there, so Bastion rejects every request
at the front door before it ever reaches the service's own check, no matter
how correct that check is. This happened for real, to a shipped WebDAV
service.

The fix is the same loopback-bridge pattern as VFS access, not a
self-contained token scheme: see
[Headless-client auth](../features/headless-client-auth.md)'s "Worker-thread
services" section for the exact `/api/secrets/<service>` (mint/list/revoke,
browser-initiated) and `/api/secrets/<service>/verify` (loopback, called by
the worker on every request) routes to use instead. With that in place,
nothing additional is needed at the Bastion layer for a new service beyond
the Supervisor-level `wsPath`/`httpPath` proxying above.

---

## 12. Worked example: a Terminal service

A minimal illustrative shape — a WebSocket shell daemon plus its own bundled
UI, the same kind of item you'd place in one of your own marketplaces:

```
terminal/
├── services/
│   ├── service.json    # id: "terminal", entry: "index.js"
│   └── index.js        # WebSocketServer + one child_process shell per connection
├── config/
│   └── terminal.json   # { "port": 0, "host": "127.0.0.1", "shell": "/bin/bash" }
└── app/
    └── index.html       # self-contained UI: fetches its own config, opens a WS
```

Running as an installed app (a window on the desktop), the bundled
`app/index.html` opens its shell socket through the broker:

```js
const ws = window.__bos.services.connect("terminal"); // needs services:read
ws.onopen = () => ws.send("ls\n");
ws.onmessage = (e) => append(e.data);
```

`connect` behaves like `new WebSocket(url)` — `onopen`/`onmessage`/`onerror`/
`onclose`, `send`, `close`, `readyState` — but the socket lives in the trusted
parent frame (`src/components/apps/service-socket-broker.ts`), which resolves
the §11 URL (`wsPath` through the Supervisor, or the direct port under plain
`npm run dev`) and opens it with the user's session cookie. A refused open
(capability not granted, another item's service, service not running) fires
`error` with a `message` saying why, then `close` with code 1006.

`close(code, reason)` refuses what a WebSocket refuses, synchronously and with
the same `DOMException`: a code other than 1000 or 3000-4999 is an
`InvalidAccessError`, a reason over 123 UTF-8 bytes a `SyntaxError`, and the
socket stays open. BOS closes an app's sockets itself — with **1000** — when its
window closes (`"window closed"`) or its frame unloads (`"page unloaded"`).
Never 1001: "going away" is the browser's own code, a script that sends it gets
`InvalidAccessError`, and the window-close one was thrown inside IframeApp's
unmount, crashing the BOS page every time a Terminal window was closed.

Opened directly in a tab instead (the ServiceCard's **Open App**), there is no
`window.__bos`; for an item of the user's own that page is same-origin, so it
reads `GET /api/services/terminal/config` and builds the §11 URL itself. A
marketplace item's page is opaque-origin in a tab too (the route's sandbox CSP),
so there it can do neither — it works inside BOS's window only.

**Never open the socket from inside the app frame.** A `marketplace`-origin
app's frame has an opaque origin, so its own `new WebSocket(...)` is cross-site:
it connects on a dev box, and is refused with a 401 behind Bastion because the
browser leaves `bos_session` off the handshake. That is how Terminal failed in
production (2026-10-15); `e2e/service-socket-broker.spec.ts` asserts the
difference on the handshake's `Cookie` header.

BOS itself doesn't ship this item — the user's marketplaces are their own GitFS
repos (§4), so there's nothing built in to seed. `tests/services/`'s
fixtures (`_worker-fixtures.ts` and `layOutItem()`/`layOutServiceAndApp()`
helpers in the integration/local-marketplace test files) construct a synthetic
item with this exact shape to exercise the real install/uninstall/registry
flow end to end — read those if you want a runnable reference to copy from.

---

## 13. Testing

Unit/integration tests for services live under `tests/services/` and run on
**Playwright's test runner** in Node mode (not a browser) —
`npm run test:unit -- tests/services/`. Conventions:
`useTestDataDir(label)` (fresh temp `BOS_DATA_DIR`), `resetServiceSingletons()`
(clears the `globalThis` registry/manager), real (unmocked) `fs`/`worker_threads`
with small fixture worker scripts (`_worker-fixtures.ts`). `integration.test.ts`
specifically exercises the real `installItemLink`/`installService` and the
one uninstall, `uninstallItem`, end-to-end, not the registry's
`registerInstalled()` shortcut the other unit tests use.

`validateManifestAtStart(manifest, serviceDirPath)` takes the service's **own**
directory and resolves `<serviceDirPath>/<entry>`. Before 035 it took a shared
root and joined `manifest.id` onto it, mirroring the old
`dataDir()/system/services/<id>` symlink farm — so if you find older code or notes
passing a parent directory, that is the reason. There is no farm now: the
installer passes `dataDir()/system/<id>/services`.

> **Green tests are not proof the feature works.** The unit suite runs plain
> Node against `serviceRegistry()`/`serviceManager()` directly — it never goes
> through `instrumentation.ts`'s boot hook, never runs under Turbopack, and
> never touches the iframe sandbox. All tests were passing while (a)
> the boot hook had never actually run once in the real app (see
> [Design heuristics](../design-heuristics.md)) and (b) `new Worker(entryPath)`
> was silently failing under `next dev`. Both were only caught by starting
> `npm run dev` and driving the real HTTP API end to end (`POST
> /api/services/<id>` with `{action:"start"}`, then checking `state ===
> "running"` and actually connecting to the bound port). Do this after
> touching anything in this doc's §4/§6 — don't stop at green tests.

---

## 14. Known limitations

- No CPU isolation between services (memory-isolated via separate V8 heaps only;
  a CPU-bound worker can still starve BOS and other services).
- No container-based services (Docker) — worker threads only, for v1.
- No port auto-retry — a configured port already in use is a hard failure; the
  user must change it in Settings.
- No direct function exports from a service — everything is the `postMessage`
  IPC protocol in §6 (native tool exposure, §15, is no exception — a tool call
  is still `tool_call`/`tool_result`/`tool_error` over the same channel, just a
  message shape the kernel treats specially).
- A service's bundled `app/` runs like any other installed app once installed
  through the Marketplace — including the `marketplace`-origin opaque sandbox.
  If it needs to talk to its own service (or any BOS API), it must go through
  the `window.__bos` broker with a granted capability, not a direct `fetch()`
  — see
  [Design heuristics](../design-heuristics.md#opaque-origin-sandboxed-apps-cant-fetch-bos-apis-directly)
  and [Apps guide](../guides/apps.md#trust-tiers-the-sdk--sandbox-028). The
  capability is the user's to give, never the item's to claim: an app from a
  third-party marketplace that declares it in its `app.json` is granted it only
  when the user confirms the install's consent dialog, which lists it; one that
  does not declare it can be granted it in Settings → Apps after installing
  ([installed apps](installed-apps.md)). Three broker methods share
  the `services:read` capability (four, counting `services.connect(id)` — a
  WebSocket to the service's own socket, opened by the parent so it carries
  the user's session; §12): `services.getConfig(id)` (config files +
  runtime state, e.g. the bound port), `services.status(id)` (`{ service:
  { state, boundPort, ... } }` — is it actually running), and `services.call(id,
  path, init?)` (proxy an HTTP call to the service's own REST bridge — the
  ONLY way an opaque-origin app's bundled UI can actually invoke its service's
  API, not just read its config; resolves the same `wsPath`/`httpPath`-if-
  present-else-direct-port base as `getConfig`/§11, then performs the real
  request from the trusted parent frame and relays the parsed JSON body back;
  the path is confined to that base by `confineUrl`, judged on the resolved URL,
  so `../../../api/marketplace` or `%2e%2e` cannot reach another BOS route).
  **All four reach the app's OWN item's service only** — the `id` must be the
  app's own id (an item's service id is its item id); another item's service
  is refused naming both (`ownServiceId`, `src/components/apps/own-service.ts`,
  the rule the `plugin` capability follows; `tests/apps/services-own-item.test.ts`).
  An app that needs its own item's **plugin** rather than its service has the
  `plugin` capability (`window.__bos.plugin.call` / `subscribe`) — declaration-
  gated, and limited to its own item's `/api/plugin/<id>/` routes and events; see
  [Item plugins §8](../plugins/item-plugins.md#8-the-apps-plugin-capability).
  A companion app should try a direct same-origin `fetch()` first (works when
  installed "local") and fall back to these broker methods on failure —
  see `bridge.ts` in the `workflows` marketplace item for a worked example.
- `settingsRegistration.configApp` is metadata only — there's no registry that
  resolves it to an actual React component; every service uses the generic
  `ServiceConfigPanel` today.

---

## 15. Services as native assistant tools (`deploymentMode: "tools"`, 039-service-tool-exposure)

A service can expose one or more agent-callable tools **without standing up an
MCP server** — the tools surface as ordinary `AssistantTool` entries
(`execution: "server"`) alongside every built-in, gated by the exact same
allowlist/deferred rules. Spec: `user-specs/039-service-tool-exposure`
(FR-001–FR-010 below). This is opt-in and fully backward compatible: a service
that never sets `deploymentMode` behaves exactly as in §1–§14.

### Opting in (FR-010)

Set `"deploymentMode": "tools"` in `service.json` (§3). Anything else, or the
field's absence, means `"default"` — no tools, current behavior. Validated by
`src/core/service/manifestValidator.ts` (enum `"default" | "tools"`; an
unrecognized value is rejected at install/start).

### Declaring your tool group(s) — REQUIRED (041-tool-groups)

A `"tools"`-mode manifest MUST also declare the group(s) its tools appear under.
Before 041 every service tool landed in a single shared `Service Tools` bucket;
that bucket no longer exists and nothing replaced it, so a tool that resolves to
no declared group is **rejected at registration**.

```json
{
  "deploymentMode": "tools",
  "toolGroups": [
    {
      "id": "workflows",
      "name": "Workflows",
      "description": "Multi-step workflow automation: creating, running and monitoring workflows.",
      "aliases": ["pipeline", "automation"]
    }
  ]
}
```

- `id` — lowercase slug, unique within the manifest. This is the stable key: the
  user's Settings → Tools edits for the group are stored against it, so renaming
  `name` is free but changing `id` orphans them.
- `description` — one line. It is what the assistant reads in its system prompt
  when deciding whether this family is relevant, AND what `find_tools` ranks
  against. There is no second place to author it.
- `aliases` — optional search vocabulary your description doesn't use.

Declaring **several** groups is supported; each tool then names which one it
belongs to via `group` on its `tool_declare` payload:

```js
parentPort.postMessage({
  type: "tool_declare",
  payload: { callId: "declare-my_tool", declaration: { name: "my_tool", group: "workflows", /* … */ } },
});
```

With exactly one group declared, `group` may be omitted and is implied. With
several declared, omitting it is an **error** — BOS will not guess which heading
your tool belongs under.

Validation happens at **install** (`manifestValidator.ts`), so a malformed or
missing declaration fails before the service ever starts, naming the offending
field. A refusal at registration time (unknown group, a multi-group service
whose tool named none, a name another owner holds — below) is written to the
service's `lastError` with the bridge's sentence and shown in Settings →
Services — it is never silently dropped.

### Declaring tools — `tool_declare` (Worker→Main, FR-001)

After sending `{ type: "initialized" }`, a `"tools"`-mode worker posts one
`tool_declare` message per tool it wants to expose:

```js
parentPort.postMessage({
  type: "tool_declare",
  payload: {
    callId: "declare-my_tool",
    declaration: {
      name: "my_tool",
      description: "What this tool does, for the model.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
  },
});
```

`ServiceManager.handleWorkerMessage` (`src/core/service/ServiceManager.ts`)
checks the service's own manifest: if `deploymentMode !== "tools"`, the
declaration is rejected and logged (`tool_declare:rejected`) — a service
can't grant itself tools by simply sending the message. Otherwise it awaits
`toolBridge().register({ kind: "service", id }, declaration, toolGroups)` —
**the one tool bridge** (`src/lib/agent/tool-bridge.ts`, `ToolBridge`; renamed
from `ServiceToolBridge` by 062, which made it serve items' tools too, [item
plugins §18](../plugins/item-plugins.md)). It:

- validates the shape (`name` matching `^[A-Za-z0-9_-]{1,64}$` — what model
  providers accept; `description` present; `inputSchema` compiles as a JSON
  Schema via Ajv — the same `new Ajv({ strict: false })` config
  `manifestValidator.ts` already uses) and throws `ToolRegistrationRefusedError`
  (`reason`, and a sentence naming tool, owner and why) instead of registering;
- **refuses a name someone else holds** (062 FR-009): a built-in tool's
  (`builtinToolNames()` in `registry.ts`, read by dynamic import — the registry
  imports the bridge), any capability id the bridge did not register (a static
  row, an integration action, an item's capability), or another owner's tool —
  *tool "file_read" may not be registered by service "x": it is BrowserOS's* /
  *… it belongs to service "okf-kb"*. First registration wins. This overturned
  039's R3, which let two services each register a same-named tool: they were
  never both usable — the registry kept whichever came last. A group id of
  BrowserOS's, or one another owner declared differently, is refused too (the
  same declaration is shared);
- stores the tool **keyed by its name** and bumps an internal `version`
  counter so `src/lib/assistant/registry.ts`'s `assistantTools()` cache
  re-composes on the very next call (no stale-cache window);
- registers a **capability descriptor** with `src/lib/agent/
  capabilities-registry.ts`'s `registerAdditionalCapabilities()`, under the
  group your manifest declared (see above), using **the tool's own name as the
  capability id**
  (not a namespaced id) — this is what makes gating (below) actually apply to
  a live tool, not just to a hand-simulated one in a test.

Declarations are static per process — a service declares its tools once at
startup; there is no mechanism to add/remove a tool without restarting the
service (spec assumption, v1).

### Registry surfacing (FR-002)

`src/lib/assistant/registry.ts`'s `assistantTools()` merges every bridge-
registered tool in (`bridgeAssistantTools()`) beside the static tool tables. A
collision cannot happen: the bridge refuses a built-in's name at registration.

### Invocation — `tool_call` / `tool_result` / `tool_error` (Main→Worker /
Worker→Main, FR-003, FR-008)

When the agent loop dispatches a call to a service tool (`runServerTool` in
`src/lib/assistant/agent-loop.ts`, same code path as every other server
tool), the generated `execute` hands off to
`toolBridge().invoke(name, args, ctx)` — the whole tool context — which:

1. **Validates `args` against the tool's compiled `inputSchema` first**
   (FR-004) — a failing validation returns an in-band error string
   immediately and **never sends a `tool_call`** to the worker at all (the
   worker never even sees the malformed call).
2. On valid args, dispatches through a `ToolDispatcher` that `ServiceManager`
   wires into the bridge at module load: `sendToolCall`/`waitForToolResult`
   in `src/core/service/workerIpc.ts` post a `{ type: "tool_call", payload:
   { callId, name, args, caller? } }` and wait for the **matching `callId`** on a
   `tool_result`/`tool_error` reply — concurrent calls never cross-talk
   because each waits on its own `callId`, not a bare message-type match. The
   wait is bounded by **ServiceManager's `TOOL_CALL_TIMEOUT_MS` (30 s)** — the
   one home of that bound (the bridge's own, unused timeout knob is gone, 062
   A-6); it is worker IPC's only: an item's in-process tool runs under the
   run's own idle-reset tool timeout.
3. The worker answers `{ type: "tool_result", payload: { callId, result } }`
   on success or `{ type: "tool_error", payload: { callId, error: { code,
   message, stack? } } }` on failure; either resolves the pending waiter.

`caller` is `{ runId, agentId }` — the run that made the call and the agent it
runs as — and is absent when no agent run made it. It is the service's only
authoritative answer to "who is calling": use it, never an argument the model
fills in, for anything that bounds the caller. The OKF Knowledge Base derives a
nested ingest's reference depth from the job whose run is calling; a depth the
model passed itself was a bound it could switch off by leaving it out.

A service's tool is dispatched over worker IPC (`BridgeTool.dispatch ===
"worker-ipc"`); an item's is `"in-process"`. No other transport is wired up
(FR-008's backend-agnostic contract is the message types, not a shipped HTTP
path).

### Gating — allowlist + deferred, exactly like a built-in (FR-005)

Service tools are governed by **the same two gates** as every built-in:
- **Allowlist** (`agent.tools`) — an agent must explicitly list the tool's
  name to see it.
- **Deferred discovery** — a service tool can be hidden until revealed by a
  prior `find_tools` call in the same conversation, same as any built-in.

This works because `src/lib/assistant/gate.ts` (`gateFromAgent`, per-call,
not a module-level constant) sources its `registryIds` from `listCapabilities()` — which includes every dynamically
registered capability, not just the static `CAPABILITIES` table. **This is
why `registerTool` above also calls `registerAdditionalCapabilities()`**: a
tool name that never lands in `listCapabilities()` is a server tool with no
registry entry, and `isToolOffered` (`src/lib/assistant/tools.ts`) offers such a tool to **no** agent — deny by default. (It used to
be the opposite: an unregistered tool bypassed allowlist/deferred gating
entirely and reached every agent.) The capability id **must** equal the tool's
model-facing name (not a namespaced id) for this to line up — see
`tests/services/tool-integration.test.ts`'s "a real worker's declared tool is
gated by allowlist exactly like a built-in" test for the end-to-end proof
(unlike `tests/services/gate.test.ts`/`tool-gate.test.ts`, which register the
capability by hand to unit-test the gate logic in isolation).

Names are unique (above), so a tool's capability descriptor is its alone and
goes with it.

### Lifecycle cleanup (FR-006)

`toolBridge().unregisterOwner({ kind: "service", id })` — removing every tool
the service owns, its capability descriptors, and each group whose last tool
went — is called from:
- `ServiceManager.stop()`, before the worker is torn down;
- the crash path (`src/core/service/CrashRecovery.ts`'s unexpected-`exit`
  handling) — a crash unregisters immediately; a subsequent restart
  re-declares and re-registers via a fresh `tool_declare`;
- `service:uninstalled` (emitted by `removeServiceFacet` in
  `src/system/marketplace/install/serviceInstaller.ts`, the uninstall's service step).

Because `assistantTools()` re-composes lazily off the bridge's `version`
counter, a **new** run started after unregistration never sees the removed
tool. A run already **in flight** snapshotted its own `tools` map at start
(`Object.assign(run.tools, assistantTools())` in
`src/lib/assistant/start-run.ts`) and keeps dispatching against that
snapshot for the rest of the run — a call to a since-stopped tool within that
same run degrades to an in-band tool error (next section), not a crash and
not silently ignored.

### Errors are always in-band, never a crash (FR-007)

A `tool_error` from the worker, an IPC-level failure (timeout, or the worker
exiting mid-call), or a kernel-side schema rejection (FR-004) all end up as a
thrown `Error` from `toolBridge().invoke()` — `runServerTool` (agent-
loop.ts) already converts any server-tool exception into an in-band `Error:
<tool>: <message>` string returned to the model. BOS itself never crashes and
the run continues.

### Trust (FR-009)

The worker-IPC transport is trusted by construction: only `ServiceManager`
holds the `Worker` reference, and only BOS ever posts a `MainToWorkerMessage`
to it — there is no path for anything outside BOS to send a `tool_call`.

### Key files

| Path | Role |
|---|---|
| `src/core/service/serviceToolTypes.ts` | Framework-free types: `ToolDeclaration`, `ToolGroupDeclaration`, `ToolInvocation`/`ToolInvocationResult`, the `services.tool-bridge` log component constant. |
| `src/lib/agent/tool-bridge.ts` | `ToolBridge` — the one tool bridge: register (unique names, groups)/unregister/unregisterOwner/invoke, Ajv validation, capability-registry sync, worker and in-process dispatch, structured logging. |
| `src/core/service/workerIpc.ts` | `sendToolCall`/`waitForToolResult` — `callId`-keyed dispatch and timeout/cancellation. |
| `src/core/service/ServiceManager.ts` | `tool_declare` handling (opt-in check), lifecycle wiring (register on declare, unregister on stop/crash/uninstall), the `ToolDispatcher` wired into the bridge. |
| `src/core/service/manifestValidator.ts` | `deploymentMode` schema validation. |
| `src/lib/assistant/registry.ts` | Merges bridge-registered tools into `assistantTools()`. |
| `src/lib/assistant/gate.ts` | Source `registryIds` from `listCapabilities()` so dynamically-registered tools are gated like built-ins. |
| `tests/services/_tool-service-fixtures.ts`, `tests/services/_worker-fixtures.ts` (`TOOL_DECLARING_WORKER`) | Shared stub service (declares `echo_tool`) reused by unit, integration, and e2e tests. |
| `e2e/039-service-tool-exposure.spec.ts` | End-to-end self-test: install → start → the assistant calls the declared tool → the real result comes back. |

### FR → implementation quick reference

| FR | Covered by |
|---|---|
| FR-001 (declare at startup) | `tool_declare` handling, `ServiceManager.ts` |
| FR-002 (surface into `AssistantTool` registry) | `registry.ts`'s `assistantTools()` merge |
| FR-003 (invoke, get a result) | `workerIpc.ts` + `tool-bridge.ts`'s `invoke()` |
| FR-004 (schema validation before dispatch) | `tool-bridge.ts`'s Ajv check in `invoke()` |
| FR-005 (gated like a built-in) | `registerAdditionalCapabilities()` in `register`/`unregister` + `listCapabilities()`-sourced `registryIds` in `gate.ts` |
| FR-006 (removed on stop/uninstall) | `unregisterOwner()` called from `stop`/crash/`service:uninstalled` |
| FR-007 (errors in-band, no crash) | thrown `Error` from `invoke()` → `runServerTool`'s existing catch-all |
| FR-008 (IPC contract, backend-agnostic) | `tool_call`/`tool_result`/`tool_error` message types |
| FR-009 (trust boundary) | worker-IPC trusted by construction |
| FR-010 (manifest opt-in) | `deploymentMode` in `manifestValidator.ts` |
