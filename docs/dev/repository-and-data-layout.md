# Repository & data layout

## Repository map

```
seed/spec-store/                 Shipped bundle that seeds the system spec store (018)
seed/method-packs/<id>/          METHOD PACK: descriptor (method.json) + templates + agents/ + skills/
                                 spec-kit ships as one; `.specify/` is gone (046)
data/specs/  (BOS_SPECS_ROOT)    External spec stores — GITIGNORED, not tracked; seeded at
                                 runtime. Relocated from <cwd>/specs to <dataDir>/specs by 027
                                 so user specs live in the per-user data volume (survive a VFS
                                 wipe, isolated per user). Overridable via BOS_SPECS_ROOT — the
                                 Supervisor sets it to a preview's <worktree>/specs (020).
  bos-system-specs/              BOS-owned system store — READ-ONLY at runtime (Option B, 027):
                                 seeded/synced from seed/spec-store/; edited as SOURCE via the
                                 Developer agent. Organized into Projects (037) — a "bos" Project
                                 holds the NNN-feature specs (e.g. bos/000-browseros-core/); the
                                 store root itself still holds overview.md and
                                 .specify/memory/constitution.md, outside any Project.
  user-specs/                    User-owned, writable store (own git repo); backs the
                                 Documents/Specs VFS mount (027 SpecFS). Also organized into
                                 Projects (037) — pre-existing content lives under the default
                                 "user" Project; a Project must be active (its own feature branch
                                 + git worktree under .worktrees/, below) before it can be edited.
docs/
  usage/                        End-user documentation (this guide's user half)
  dev/                          Developer/agent documentation (this tree)
CLAUDE.md                       Orientation for the developer agent
tools/
  gen-apps.mjs                  Built-in app discovery (writes src/apps/_*.generated.ts)
  supervisor/supervisor.mjs     The Supervisor control plane (live version control)

src/
  app/                          Next.js App Router
    layout.tsx, page.tsx        Root layout; SSR entry — seeds the OS store
    apps/[...slug]/route.ts     Serves installed items' app files through their
                                data/system/<id> item symlink (/apps/<id>/…)
    api/**/route.ts             All server endpoints (see api-reference.md)
  apps/                         Built-in apps — one self-describing folder each:
    <id>/manifest.ts            App metadata (AppManifest; folder name = id)
    <id>/index.tsx              Entry component (default export; "use client")
    _*.generated.ts             Auto-discovery output (gitignored; tools/gen-apps.mjs)
  core/service/                  Service daemons: ServiceRegistry, ServiceManager,
                                 CrashRecovery, DependencyResolver, PortChecker,
                                 manifestValidator, workerIpc, types
  system/marketplace/install/    Item-to-system symlink mapping (symlinkManager.ts),
                                 install/uninstall (serviceInstaller.ts)
  os/                           Framework-free OS core
    types.ts                    AppManifest, OSSettings, WindowInstance, VfsEntry …
    apps.ts                     BUILTIN_APPS (sorted) + getApp()
    data-dir.ts                 dataDir(): BOS_DATA_DIR or <cwd>/data  (runtime state
                                + installed items: one system/<id> symlink each)
    atomic-write.ts             writeFileAtomic() (temp + rename)
    vfs.ts                      Virtual file system (jailed to data/vfs)
    settings.ts                 OS settings (data/settings.json)
    wallpapers.ts               Wallpaper presets + wallpaperToCss()
  store/
    os-store.ts                 Zustand vanilla store: windows/apps/settings + actions
    os-provider.tsx             OSProvider, useOSStore(selector), useOSStoreApi()
  components/
    desktop/                    Desktop, WindowManager, Window, Dock, Topbar,
                                VersionControls, FirstRunWizard, icons.tsx
    apps/                       Shared app UI: registry.tsx, IframeApp, ProviderSettings,
      assistant/                ConversationPanel, InfoPanel, AgentSelector
      settings/                 AppearanceTab, AppsTab, SkillsTab, AssistantTab,
                                DevHarnessTab, DataFsTab, VersionsTab, ConfigForm
    agent/                      CopilotKit wiring + *Actions.tsx + renderers
  lib/
    os-client.ts                Client fetch helpers: fsClient, settingsClient
    net.ts                      fetchText()/fetchResource() (web_fetch's local path)
    ssrf/                       fetchPublic() + isPrivateAddress() (THE SSRF guard)
    mime.ts, proxy-path.ts, proxy-rewrite.ts   Web-browser proxy helpers
    config/                     Pluggable config system: types, registry, store
    plugins/                    Agent-run hook pipeline: registry.ts, settings.ts, types.ts,
                                legacy-config.ts (the guard itself is assistant/hooks.ts)
    marketplace/                 schema.ts, client.ts — marketplace manifest + install glue
                                (apps, skills, specs, services, server plugins)
    apps/                       store.ts (install/uninstall/purge), build.ts (esbuild),
                                item-files.ts (item file content + limits)
    process/                    THE way server code starts a process (058): index.ts
                                (execFile, start, runOnServerExit), connection.ts, the
                                helper process-helper.mjs. Lint refuses child_process elsewhere
    gitfs/store.ts              Thin git layer for the content repo
    datafs/                     probe.ts (fs capabilities; the clone itself is the Supervisor's)
    devharness/                 harness-config.ts (cli: claude|opencode, or mcp),
                                supervisor.ts (client)
    docs/store.ts               Read-only reader of the project docs/ trees (usage + dev)
    system/git.ts               Scoped git helper (branch/add/status)
    dev/repo-fs.ts              Repo-scoped source reader (read-only, jailed, refuses data/)
    mcp/                        client.ts, stdio-transport.ts, store.ts, types.ts, ui.ts
    automation/playwright-mcp.ts   Managed Playwright MCP server config
    playwright/probe.ts         Shared "is a browser available?" probe
    workflows/                  types, store, runner, validate, generate, install, template
    agent/
      config.ts                 CORE_POLICY (always-on) + DEFAULT_PERSONALITY
      instructions.ts           composeInstructions(): policy + agent + memory + skills
      provider.ts, provider-meta.ts   AI provider config + metadata; familyOf()
      sampling.ts               what a run samples with; SAMPLING_CAPABILITY per provider (060)
      reasoning.ts              reasoning effort (065): four levels, REASONING_CAPABILITY per
                                provider, and the sampling Anthropic refuses alongside it
      model-call/               THE model call (056): callModel(), one streaming adapter per
                                provider API, transport, named failures, continuation
      llm.ts                    complete() + runToolLoop() on callModel
      embeddings/               THE embeddings call (065): embedTexts(), typed errors
      tool-manifest.ts          Curated tool list shown in the Tools panel
      conversations.ts          VFS-backed thread + message store (keyed by agentId)
      conversations-sanitize.ts trimToSettledTail() (never resume an in-flight turn)
      card-collapse.ts          Event-card collapse store (timers OUTSIDE React)
      nested-events.ts          Encode/parse nested sub-agent event trees
      subagent-events.ts        Live delegation event store (keyed by task)
      memory/curated.ts, tool.ts        Curated USER.md/MEMORY.md + the memory tool
      skills/store.ts, improve.ts, curator.ts, usage.ts   Skill library + GEPA + Curator
      subagents/store.ts, types.ts, runner.ts, claude-runner.ts, tools.ts, markdown.ts
data/                           ALL runtime state (gitignored) — see below
```

---

## Data layout (`./data`, gitignored, `BOS_DATA_DIR`)

| Path | Contents |
|---|---|
| `data/vfs/` | The user VFS (Documents, Pictures, Desktop). Chat history at `data/vfs/Documents/Chats/<id>.json` — each file carries `agentId` (the sole partition key), `title`, `createdAt`, optional `activeFeatureBranch`, optional `archived` (missing = `false`; hidden from default lists + read‑only until unarchived), and the message array. Old files with a `group` field are migrated to `agentId` on first read. Active conversation per agent is tracked in `localStorage` as `bos.activeConversation.<agentId>`. Workflows at `data/vfs/Workflows/`. |
| `data/specs/` | External spec stores (`BOS_SPECS_ROOT`, 027), each organized into Projects (037-project-layer, `<store>/<project-id>/...` — pure organizational folders, no git-activation of their own). `bos-system-specs/` (**read-only, unconditionally**, seeded from `seed/spec-store/`) + `user-specs/` (writable only on a real `bos/*` feature branch — the same one used for BOS's own source; backs the `Documents/Specs` SpecFS mount). `.worktrees/<storeId>/<branch>` holds `os/fs/spec-fs.ts`'s self-provisioned 020 feature-branch worktrees (used when the Supervisor isn't running). |
| `data/settings.json` | OS settings (wallpaper, accent, theme). |
| `data/config/<ns>.json` | Generic per‑namespace config (e.g. `dev-harness`, `browser-automation`, `datafs`, `assistant`, `build-studio`). `plugins.json` holds the hook-pipeline's active set + order + per-plugin config. |
| `data/user-marketplaces/<id>/` | The user's **own** marketplaces (071) — every one a git repo with the same layout as any marketplace clone: `marketplace.json` + `items/<id>/`. The folder **is** the registration: discovered by listing this directory (`listWritableMarketplaces`, `src/lib/marketplace/writable.ts`), created and deleted only by Settings → Repositories or the setup wizard. BOS maintains each `marketplace.json` by merge, but never populates or deletes item content. Each `items/<id>/` is an item source (`services/`, `config/`, optional `app/`/`plugin/`/`spec/`/`doc/`); `dataDir()/system/*` symlinks point at `items/<id>` once installed. See [Your marketplaces](#your-marketplaces-datauser-marketplaces-071). |
| `data/system/<item-id>` | **The** installed-state record (035): one symlink per item, pointing at the item wherever it lives (`data/marketplace/<mktId>/items/<id>` or `data/user-marketplaces/<mktId>/items/<id>`). Facets are found by a depth-2 scan through it (`readItemFacets`, `src/system/items/installed.ts`) — `<id>/app/`, `<id>/services/service.json`, `<id>/plugin/bos-plugin.json`, `<id>/spec/`, `<id>/docs/`, `<id>/method/method.json`. Removing the link is one `rm`, done by the one uninstall (`uninstallItem`). Installing copies nothing but the agents the item brings (into `data/agents/`, removed again by its uninstall unless the user edited them). |
| `data/system/.method-pack-opt-ins.json` | The user's consent for items whose code (a plugin, a service, or a method pack's executable `tools`) comes from a marketplace other than their own (057 FR-005a, `src/system/items/origin-opt-in.ts`): a JSON list of **item** ids. Recorded by the Marketplace install's consent dialog (`trust: true`), revoked by uninstall; read by the plugin loader, the method-pack registration and the service manager. The name predates 057 (method packs had it first) and is kept so an older BOS still reads it. Per process, beside the install links: a consent given in a preview stays with that preview's install. |
| `data/system/.plugin-opt-ins-grandfathered` | Marker of the one-time boot pass (`plugin-consent-grandfather`) that recorded consent for every marketplace plugin or service item installed before 057. Written only after every record succeeded; absent → the pass runs again on the next boot. |
| `data/system/config/<item-id>/` | BOS-owned mutable state for an item: its `config/` defaults seeded at install (never a `runtime.json`), its user-editable service config file(s), plus what BOS writes at runtime — `capabilities.json`, and `runtime.json` (the port/host the service is bound to, present **only while it is bound**; the Supervisor routes the service's traffic by it). Survives uninstall, so a reinstall keeps the user's settings. The one permitted copy — config must never live inside a read-only marketplace clone. |
| `data/marketplace/<mktId>/items/<itemId>/` | Marketplace item clones (source for `installMarketplaceItem`, left in place after uninstall for re-install). |
| `data/app-data/<item-id>/` | **Canonical data** (`canonicalDataDir()`, so it survives a discarded preview): an item's own data directory — what its plugin writes through `sdk.data` (`src/lib/bos-plugins/item-data.ts`), plus two entries BOS's stores own: `storage.json` (the app `storage` capability, `src/lib/apps/app-storage.ts`) and `conversations/` (reserved for 058). Never inside the item. Kept by uninstall; deleted by the uninstall dialog's "Also delete data". |
| `data/app-storage/<item-id>.json` | **Canonical data.** The legacy location of an app's key/value storage, kept as a **mirror** of `app-data/<id>/storage.json`: every write goes to both, because older BOS versions sharing canonical data still read and write this file; a read loads both, and when they differ the later one wins wholly. Deleted with `app-data/<id>/` by "Also delete data". |
| `data/logs/services/<id>.log` | Service worker stdout/stderr, tailed by the Settings log viewer. |
| `data/provider.json` | AI provider config incl. the API key — **masked** in API responses. Optional `maxContinuations` (056; absent = the endpoint's default). |
| `data/mcp-servers.json` | Chat MCP servers. |
| `data/memory/USER.md`, `data/memory/MEMORY.md` | Curated memory surfaces. |
| `data/skills/<id>/SKILL.md` (+ `scripts/`, `references/`) or `data/skills/<id>.md` | Skill library. `.usage.json` sidecar + `.archive/`. |
| `data/agents/<id>/AGENT.md` | Agent definitions — sub‑agents AND the assistant's personality agents, and the agents installed items bring (copied in with an `.installed-from.json` provenance record; an item's agent may be `visibility: item`). |
| `data/agents/<id>/.permissions.json` | An installed item's agent only (068): the permissions the USER changed — per field (`tools`, `skills`, `mcp`, `deferredTools`) the ids added to and removed from the item's defaults. Applied over the item's `AGENT.md` by the agent store's one composition, excluded from the copy's content hash, kept by an update, removed by the uninstall. Absent when the user changed nothing; written atomically; an older BOS ignores it (the agent runs on its item's defaults there). |

> **Schema compatibility:** `data/` layout changes migrate **forward**, with no
> backward‑compatibility shims — waived for now, while BOS has one user (071). What
> is not waived: existing data is migrated to the new layout by one migration under
> `tools/migrate/`, canonical data, every data clone and worktree included. Restore
> the old rule (older code must still read new data) before BOS has a second user.
> See [design heuristics](./design-heuristics.md#data-layout-changes-migrate-forward).

---

## Your marketplaces (`data/user-marketplaces/`, 071)

The user's **own** marketplaces — as many as they like, each a GitFS repo with
exactly the same shape as any published one, so the same repository can serve as
either (`034-user-apps-marketplace-parity`):

```
data/user-marketplaces/
├── alex-apps/                ← id = folder name, fixed for life
│   ├── .git/
│   ├── marketplace.json      ← BOS-maintained, by MERGE (see below)
│   └── items/<id>/           ← services/, config/, optional app/ plugin/ doc/, and its specs:
│       └── specs/            ←   spec-kit · BOS: spec-store.json + NNN-feature/ folders (092)
└── team-apps/
    └── …
```

**An app's specs (087, 092).** The folder holding the item's `spec-store.json` (else
`spec/`). Under spec-kit · BOS an app is upstream's project: `specs/NNN-feature/`, one
folder per feature. A folder holding `spec.md` directly is one spec (another method's
app). `tools/migrate/092-speckit-apps.mjs` moved each spec-kit app's one spec from
`spec/` to `specs/001-<app>/`, in every checkout of the user's marketplaces (canonical
data and each data clone's, committed in each), including marketplaces registered
by symlink. It updates corresponding catalog paths without changing versions or
other item metadata. The Supervisor runs it at startup, and
BOS's boot refuses an app left unmigrated, naming the command:

```
node tools/migrate/092-speckit-apps.mjs [canonicalData] [clonesDir]
```

**The folder is the registration.** There is no list beside it: a marketplace is
any directory under `user-marketplaces/` whose name is one safe path segment
(the item-id rule) — **or a link to one**: a developer who keeps their items in a
checkout of their own links it in (`user-marketplaces/mine -> ../../my-checkout`),
and it is as much theirs as a folder. One resolver reads it — `src/lib/marketplace/writable.ts`
(`listWritableMarketplaces`, `getWritableMarketplace`, `marketplaceOfItem`,
`marketplaceChoices`) — and the Supervisor, which cannot import BOS, carries the
same rule in `tools/supervisor/lib/marketplaces.mjs`. Both are held to one fixture
(`tests/fixtures/user-marketplaces.mjs`) by their own contract tests; change one
and the other's test is where you find out. A directory without `.git` is still
**listed**, with an `error` — a marketplace that silently vanished from every list
would read as data loss; so is a link that leads nowhere, with the reason — but
only a repository can hold items.

**No id is special.** There is no "default" marketplace and no code path that
names one: `tests/marketplace/no-user-apps-literal.test.ts` fails on a hardcoded
marketplace path anywhere in `src/`, `tools/supervisor/` or `seed/`. The id is at
once the folder name, the GitFS id, the tag remote configs are stored under, and a
branch scope's `marketplaceId`, which is why it can never be renamed. The name you
see everywhere comes from the repo's own `marketplace.json`.

**Item ids are unique across all of them.** `installItem` refuses an id that
already exists in another of the user's marketplaces, and adding a marketplace
whose item ids clash is refused. That is what lets *an item's marketplace be
wherever it lives* (`marketplaceOfItem`): no tool asks "which marketplace?" for an
existing item.

BOS never creates a marketplace on its own — only when the user adds one
(Settings → Repositories, the setup wizard; `addWritableMarketplace` /
`removeWritableMarketplace` in `src/lib/marketplace/writable-admin.ts`) — and never
populates or deletes item content. Installing an item only ever creates a symlink
under `dataDir()/system/`; uninstalling only ever removes it. A marketplace is the
install target for every item the user authors, **apps included** — an
assistant-built app lands at `items/<id>/app/` in the marketplace its feature
branch is tied to (see [Installed apps](./apps/installed-apps.md)).

**BOS does maintain each `marketplace.json`**, which reverses the earlier "never
write generated artifacts here" rule. It writes only that one file, only by
reconciliation — add entries for new `items/` directories, prune entries whose
directory is gone, never touch a field it did not author — and only when the
serialized result actually differs from what is on disk, so reading the catalog
never dirties the repo. Regeneration is forbidden: curated `tags`, `icon`,
descriptions, non-standard entrypoints (`items/x/app/dist`) and plugin facets
(`voiceEngine`, `runtime: "plugin-served"`) exist only in the manifest. A
marketplace with no manifest yet is named after its id. Registering a read-only
marketplace whose manifest id matches one of the user's is rejected as a
duplicate, and the other way round. Each marketplace shows up as its own row in
Settings → Repositories. See [Service Daemons](./apps/services.md).

### The 071 migration (`data/user-apps` → `data/user-marketplaces/user-apps`)

Before 071 there was exactly one local marketplace, `data/user-apps/`. It is moved
once, **keeping its id** `user-apps` (so its remote configs keep resolving), by
`tools/migrate/071-user-marketplaces.mjs` — plain Node, no BOS imports, every step
idempotent on its own:

1. canonical `data/user-apps` → `data/user-marketplaces/user-apps` — a **link**
   (`data/user-apps -> ../../bos-marketplace`, a checkout kept elsewhere) is moved
   as a link to the same target, made absolute, never deleted;
2. the same in every data clone (`BOS_DATA_CLONES/bos/<branch>`) — a mounted branch
   worktree is moved and then `git worktree repair`ed, so open branches keep working;
   a clone's link to canonical's old place is re-made pointing at the new one;
3. every install link (`system/<id>`) that pointed into the old path, in canonical
   data and every clone, is rewritten (`relinkItems`, absolute stays absolute);
4. every `marketplace-item` scope in `data/system/branch-scopes.json` gets
   `marketplaceId: "user-apps"`;
5. a code worktree's stale `data/user-apps` convenience link is removed.

It refuses, naming both paths, when both the old and the new folder exist.

**Who runs it.** The Supervisor, first thing at startup, before anything reads the
data it moves (`runDataMigrations`, `tools/supervisor/lib/data-migrations.mjs`) —
it owns canonical data, the clones and the worktrees. When it moved anything it
also logs every open `bos/*` branch whose **code** predates 071: that branch's
preview still looks for `data/user-apps`, so its apps do not load there until the
branch is updated from base (accepted, not shimmed). BOS run **without** a
Supervisor does not migrate: its first boot step, `user-marketplaces-layout`
(`src/lib/boot/steps.ts`), fails on a legacy `data/user-apps` and names the
command, and every step that loads item code (method packs, plugin consent, item
plugins, the service registry) is skipped with it as the reason. Run

```
node tools/migrate/071-user-marketplaces.mjs [canonicalData] [clonesDir] [worktreesDir]
```

from the BOS checkout (defaults: `BOS_DATA_DIR` or `./data`, `BOS_DATA_CLONES` or
`./bos-data-clones`, `BOS_WORKTREES` or `./bos-worktrees`), then start BOS again.

---

## Registered repositories (050)

A spec store is discovered by **scanning `BOS_SPECS_ROOT`** for a directory —
symlinks included — carrying a `spec-store.json`. There is **no registry file**,
deliberately: a second list beside the scan that already answers "which
repositories exist" is the shape of every "my repo vanished" report. Registering
writes exactly what the scan reads:

```
clone or git init  ->  ensure the method's store root  ->  write spec-store.json  ->  symlink
```

Removing the symlink is a complete deregistration. Every step is inspectable on
disk.

### A store root may live INSIDE its repo

`SpecStore` separates two paths, and they are not always the same directory:

| Field | Is | Used for |
|---|---|---|
| `root` | what spec-fs jails writes to | reads/writes, path containment |
| `repoRoot` | the git repo that versions it | history, `git show <ref>:<path>`, branch state |

Three shapes, one rule — **`repoRoot` is the nearest ancestor holding `.git`**:

| Store | `root` | `repoRoot` |
|---|---|---|
| `user-specs` | the repo itself | the same directory |
| an item | `user-marketplaces/<m>/items/<id>/spec` (or the folder holding its `spec-store.json`, 087) | its marketplace's repo `user-marketplaces/<m>` |
| a project | `<repo>/openspec` | `<repo>` |

**The walk up is bounded to one level** (`MAX_REPO_WALK_UP`). Unbounded, it
adopts any unversioned directory into whatever repo sits above it — and under
the data dir that is **BOS's own checkout**, which would then version a user's
specs and accept git writes against it. A method-declared store root is one path
segment, so one level covers every real case. Raise it only when a method
declares a deeper offset; make the declaration the reason.

### Where a method puts its specs

`MethodDescriptor.storeRoot` — one segment, relative to the repo root:

| Method | `storeRoot` |
|---|---|
| spec-kit | `specs` |
| BMAD | `docs` |
| OpenSpec | `openspec` |

BOS does not invent a location. A framework's own CLI must keep working on the
same checkout, so specs go where that framework looks for them. **This bounds
the spec store, not BOS** — ordinary development writes go anywhere in the repo,
because driving a pipeline over an application you cannot edit is pointless.
Conflating the two is a mistake worth naming: they are different write paths
with different rules, and only the first is jailed.

### Kind

`spec-store.json` carries `kind` — `system` / `user-specs` / `marketplace` /
`arbitrary`. **Recorded, not inferred**, so it survives a restart and travels
with the repository rather than being guessed from where a directory sits.

An **absent** `kind` keeps today's behaviour exactly (a directory-scanned store
is `user-specs`), so no existing store changes meaning and there is no migration.

Registration itself writes only `arbitrary` since 071: a marketplace the user
adds is one of their own marketplaces under `user-marketplaces/`, not a spec
store (see [Marketplaces are not registered here](#marketplaces-are-not-registered-here)).
`marketplace` stays a readable kind for the store-kind rules.

Kind decides binding scope and what a Project is — see `src/lib/specs/store-kind.ts`
and 049's table. **Kind and ownership are different axes**: only
`bos-system-specs` is BOS-owned and read-only; every other kind, arbitrary repos
included, is the user's and writable on a branch.

### "The store IS one project" is about BINDING, not nesting

050's table reads *the repo **is** one project* for `user-specs` and for an
arbitrary repo. That is the **binding scope** column's companion: one workflow
governs the whole repository. It does not remove the 037 Project folders — the
directories under a store (`build-studio/`, `assistant/`, …) still exist, still
scope feature numbering, and are still created and renamed through
`lifecycle.ts`.

So Build Studio calls them **folders**, not Projects, in everything a user
reads. A repository the user added IS their project; offering "New project"
inside it described the model's unit and said nothing true to the person looking
at it. The server ops keep the `*-project` names — that is the unit's name in the
model, not a word for the UI.

### Store discovery exists twice, and must agree

`src/lib/specs/stores.ts` decides what BOS treats as a store.
`tools/supervisor/lib/coupled-repos.mjs` decides what gets **mounted as a
worktree** for a feature branch. They are separate processes — the Supervisor is
plain ESM with no TS build — so the rule is written twice, and the two copies
must stay identical: a store BOS will happily write to, but the Supervisor never
mounts, has nowhere to put the write.

They drifted, silently, in two ways that each make a store unwritable on a branch:

- **`Dirent.isDirectory()` is false for a symlink.** `readdir` does not follow
  links, and a store is routinely a symlink into a repo kept outside the data
  dir. In such a deployment the Supervisor mounted *nothing at all*.
- **`.git` was required INSIDE the store root.** That skips any store that is a
  *subdirectory* of its repo — exactly the shape 050 gave registered
  repositories, whose specs live at `<repo>/specs` or `<repo>/openspec`.

Both are fixed, and `tests/specs/symlinked-store-discovery.test.ts` pins the
agreement by running the Supervisor's own `listSpecStores()` in a child process
(its `SPECS_ROOT` is read at module load, so it has to be a real process) and
comparing the result to `listStores()` on one fixture.

**They also agree on what counts as "not there".** Both answer an absence —
`ENOENT`/`ENOTDIR`: no specs root yet, no manifest, no `.git`, a dangling link —
as "not a store", and **throw** on everything else (`isAbsence` in each). Both
used to read every failure as "no stores", so a specs root BOS could not read
(permissions — e.g. after a `docker exec` as root) made every store vanish from
Build Studio and Settings → Repositories, and made a promote couple no spec
store at all, i.e. promote a feature without merging its specs. The Supervisor
merely logged it. Pinned by `tests/specs/stores-read-errors.test.ts` and
`tests/supervisor/spec-store-discovery-errors.test.mjs`.

The two startup-hygiene passes that list stores — `pruneAllCoupledWorktrees` and
`reconcileWorkspaces` — contain the failure on purpose: they log it and
reconcile nothing that boot (no workspace is reclaimed on the strength of a
listing that failed), because a Supervisor that will not start cannot be
repaired from the UI. Every path that *depends* on the answer lets it throw.

**A mount is the store's REPO, not the store.** For most stores they are the same
directory. For a registered repository they are not, so the mount is the whole
project and `resolveInStore` descends by
`path.relative(store.repoRoot, store.root)` to reach the store inside it. The
offset is derived from what BOS already resolved rather than reported by the
Supervisor — one less thing the two sides have to agree about.

### Every write needs a feature branch — creating a folder included

`prepareStoreWrite` (`src/lib/specs/branch-route.ts` — the one write preparation
both spec doors call) has no exemptions. A Project manifest
used to be one, so that making an empty folder did not require picking a branch.
That was defensible while every store was BOS's own and became wrong the moment
050 admitted the user's repositories, where the write is a commit on their
branch. It also produced a half-made thing: the folder landed on the default
branch, and every attempt to put content in it was then refused.

The refusal is a `BranchRequiredError` carrying `code: "branch_required"`
(`src/lib/specs/error-codes.ts`, framework-free so the client can import it).
The message is written for an AGENT — it names `dev_branch_request`, its
argument, and the retry, because a sub-agent that hits this mid-run cannot guess
the recovery. The code is what lets Build Studio recognise the case and address
a person instead, without matching on prose.

### Refusals

Registration refuses rather than warns, because both cases put two jails over
one worktree and diverge silently:

- **Duplicate** — by resolved path, and by remote URL normalised across
  `git@host:owner/repo.git` / `https://host/owner/repo`.
- **Nested** — in either direction, relative to an already-registered repo.

A failed registration rolls back in reverse and leaves nothing: partial
registration is worse than failure, because it looks like success *and* blocks
the retry.

### Marketplaces are not registered here

A marketplace of the user's is added through the same Settings → Repositories
dialog (Kind = Marketplace) but is **not** a spec store and has no
`spec-store.json`: it is a repository under `user-marketplaces/<id>/`
([above](#your-marketplaces-datauser-marketplaces-071)), its stores are its
items, and the route hands it to `addWritableMarketplace` instead of
`registerRepository`. Both paths share one duplicate-remote check,
`ownerOfRemote` (`src/lib/specs/remote-owner.ts`), which matches a URL against
every remote of the user's marketplaces, the registered read-only marketplaces
and the spec stores — so a repository cannot be added twice under two kinds.

## Environment variables

| Var | Effect | Default |
|---|---|---|
| `BOS_DATA_DIR` | Runtime‑state root (includes the user's marketplaces under `user-marketplaces/` and install links under `system/`) | `<cwd>/data` |
| `BOS_SPECS_ROOT` | Spec-store container root. The Supervisor sets it explicitly per version (020): previews → `<worktree>/specs` (store worktrees on the feature branch), base → the canonical root | `<dataDir>/specs` |
| `BOS_SPECS_SEED` | `0` disables store seeding (set by the Supervisor for previews — seeding is base's job) | — |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` | Seed the default provider | — |
| `BOS_AGENT_MODEL` | Seed the default model | `claude-sonnet-4-6` |
| `BOS_MCP_SERVERS` | Comma‑separated MCP endpoints to seed | — |
| `BOS_DEV_HARNESS_URL` | Default remote Claude harness URL | `http://wingman.akhbar.lan:7272/mcp` |
| `BOS_SUPERVISOR_URL` | Set by the Supervisor so the app talks back to it | — (unset = in‑place) |

The Supervisor (`tools/supervisor/supervisor.mjs`) reads additional env vars
(`BOS_PUBLIC_PORT`, `BOS_PORT_BASE`, `BOS_PORT_POOL_SIZE`, `BOS_BASE_BRANCH`,
`BOS_WORKTREES`, `BOS_DATA_CLONES`, `BOS_CANONICAL_DATA`, `BOS_PUSH_MODE`, …) — see
[Live version control](self-modification/live-version-control.md).
