# Build Studio (spec-kit subsystem)

Build Studio adds spec-driven development to BOS. It is assembled from existing
primitives (a sub-agent, a skill, a built-in app, one API route) plus a spec-scoped
filesystem jail. It writes no source itself — implementation is delegated to the
Developer.

## Pieces

- **Spec stores** (018/020) — specs live in external git repos under `BOS_SPECS_ROOT`
  (default `/specs`, gitignored), each a self-describing folder (git repo + `spec-store.json`
  manifest declaring `owner`/`writable`/`requiresPromote` — the latter retained as metadata).
  Discovery + manifest: `src/lib/specs/stores.ts`; container config `src/os/specs-dir.ts`;
  seeding (system store from `seed/spec-store/`, additive; skipped when `BOS_SPECS_SEED=0` —
  previews) `src/lib/specs/seed.ts`; commit-on-save + draft-branch reads (list/diff/`git show`)
  `src/lib/specs/store-git.ts`.
- **Project layer** (037) — every directory-scanned store (`system`/`user`/`marketplace`
  owner, never `item`) is organized into **Projects**, `<store>/<project-id>/...`, with
  arbitrary plain sub-folders allowed below a Project; a directory is a feature leaf iff it
  directly contains `spec.md` (`src/lib/specs/projects.ts`: `listProjects`/`getProject`/
  `createProject`/`isFeatureLeaf`). `seed.ts`'s `migrateToDefaultProject()` wraps
  pre-existing flat content into a default "BOS"/"User" Project once, idempotently. A
  Project is a pure organizational folder with no git-activation of its own — an earlier
  design (`project-git.ts`/`project-sessions.ts`, a lightweight per-Project git-worktree
  flow) was retired in favor of two PRE-EXISTING mechanisms, reused instead of invented:
  - `bos-system-specs` is **read-only, unconditionally** — the specs BOS ships with; never
    editable here, branch or not (see "Spec jail" below).
  - `user-specs` — a user's own customizations to BOS core (including built-in apps) — is
    writable only on a real `bos/*` feature branch, the SAME branch used for BOS's own
    source code. Build Studio reads it directly from this window's own embedded chat
    conversation (`useActiveConversation(buildStudioAgent)`, `src/lib/agent/conversations.ts`)
    — the exact "Active feature branch" dropdown already rendered in that chat pane
    (`FeatureBranchSelector`, `src/components/apps/assistant/AgentSelector.tsx`); no separate
    Build Studio branch picker exists. The whole store's write-availability is shown as one
    badge next to its group header (`data-testid="user-specs-branch-badge"`), not per-Project.
- **Item-owned stores are branch-coupled too** — an `owner: "item"` store (the `spec/`
  folder of an item in one of the user's own marketplaces, `item-stores.ts`) has no Project
  of its own, and no activation state of its own either. Its content lives in its
  marketplace, `data/user-marketplaces/<m>`, which the Supervisor mounts as a worktree on a
  `bos/*` feature branch **scoped to that marketplace** (`coupled-repos.mjs`'s
  `coupledReposFor`, 071), so an item's spec travels with its app/service code AND with BOS's
  own source, and promotes or discards as ONE operation. Writes therefore require the same
  active feature branch every other writable store does (`branch-route.ts`'s
  `prepareStoreWrite`, unconditional), and the elicitation the
  agent hits is the same `dev_branch_request` one. Because a marketplace is a different repo
  from the `<codeWorktree>/specs/<storeId>` mounts, item stores get their own resolver
  (`branchItemStoreRoot` → `<previewDataDir>/user-marketplaces/<m>/items/<id>/spec`, or the
  item's own spec folder on the branch, 087) — a path
  difference, not a policy difference; it refuses a branch that couples another marketplace
  (or none), since the item is not on it. History and `git show <ref>:<path>` go through
  `store.repoRoot` (the marketplace's repo) + `storeRepoRelative()`, never the store root, which has no `.git`
  of its own. The Supervisor's global **app-candidate** branch — a second, in-place branch
  scheme over the same repo, with its own per-item Activate/Promote/Discard row in this app
  and "Promote app"/"Discard app" buttons in `VersionControls.tsx` — is **retired**.
- **An app CREATED on a branch is discovered through that branch.** `listItemStores(branch)`
  scans every one of the user's marketplaces (`data/user-marketplaces/*/items`) **and** the
  branch's own marketplace mount (`<previewDataDir>/user-marketplaces/<m>/items`), unioned by
  id with base winning a collision; each store carries its `marketplaceId`;
  `listStores`/`getStore`/`resolveOpStore` thread the branch through to it. Without this the
  SET of items came from base while their CONTENT was read through the branch — so a new app,
  which by construction exists only on the branch (every `app_spec_*` write is refused without
  one), was written successfully and then never appeared in the sidebar. Off that branch it is
  still correctly absent: it has not promoted, and base genuinely has no such app. The branch
  lookup costs a Supervisor round trip, so both resolvers try base FIRST and only widen on a
  miss.
- **Branch-coupled drafts** (020) — feature work happens on `bos/*` branches shared
  with the BOS repo: the Supervisor mounts each store into the preview worktree as a
  git worktree on the feature branch; promote/discard of specs rides the code
  promote/discard (see `self-modification/live-version-control.md`). The old global
  `spec-candidate` branch is retired. Base renders drafts read-only from the store
  refs (no checkout) as branch-badged nodes in the spec tree.
- **Spec jail** — `src/lib/dev/spec-fs.ts`: MULTI-ROOT `list/read/write/edit/search` over
  the stores, still used by the Build Studio **app**'s own `/api/specs` route (the
  three-pane UI's tree/viewer, plus `DELETE`/`PATCH` for file remove/rename). Paths are
  STORE-PREFIXED `<storeId>/<rel>`; reads span all stores.
- **One route, two doors** — `src/lib/specs/branch-route.ts`. A spec store is reached
  through this module (Build Studio, `app_spec_*`) and through the VFS's `/Specs/<store>`
  and `/Projects/<id>` (`src/os/fs/spec-fs.ts`). Both call the ONE router, so which branch
  copy an operation resolves to, the write gate and the path rules are stated once —
  they used to be two copies that had drifted three ways (`tests/specs/spec-doors-contract.test.ts`
  runs the same cases through both doors and requires the same outcome):
  - **The gate** (`storeWriteRefusal`): a read-only store (`bos-system-specs`) is refused
    branch or not; every other write needs a branch (`BranchRequiredError`, code
    `branch_required`); the branch must be a feature branch (`bos/<name>`, `prj/<name>`) —
    checked before it reaches git or the Supervisor, on reads too.
  - **Coupling** — the Supervisor's own rule (`coupledReposFor`): a BrowserOS branch
    (`bos-core` or unscoped) couples `user-specs`; a `repository` branch that repository;
    a marketplace-item branch no directory store. A store the branch does not couple is
    READ from base (its content is not on the branch) and never WRITTEN
    (`StoreNotOnBranchError`).
  - **Where the branch copy is.** Under the Supervisor, its mount (`<worktree>/specs/<id>`,
    or a `prj/*` branch's workspace); a missing mount or a failed `begin` FAILS the read
    as well as the write, naming the branch and the cause (`BranchNotMountedError`) — base
    is never read in its place (038 FR-015). Without a Supervisor, a worktree of the store
    on the branch under `<specs root>/.worktrees/` — a write creates it; a read before any
    write finds the branch not yet cut in this store, whose content is therefore base's.
    A write never lands on the store's default branch.
  - **Paths** (`assertWritablePath`): never inside `.git`; never the store root itself; and
    in a store whose root holds Projects (`user-specs`, a marketplace store), no loose file
    at the root except what the store keeps there (`STORE_ROOT_KEEP`: `spec-store.json`
    and `overview.md`). Record gaps and open decisions in the spec that owns them.
    A registered repository and an item have no such
    root rule — the repository and the item are each one project.
  - Then a method's frozen sections (`assertEditablePath`). `prepareStoreWrite` runs all of
    it, in that order, for every write through either door.
  An item-owned store's writes commit with `commitScoped` in its marketplace's mount on the
  branch.
  `ctx.branch` resolves to a LIVE, writable worktree
  — distinct from `readFileAt(path, branch)`, which reads a READ-ONLY draft branch (020,
  `git show`, no checkout); `/api/specs`'s GET route reads the live path through the
  conversation (`conversationId`) and a draft only through `branch`, so the two are never
  confused. `readFileAtRef`/`resolveStoreRoot`
  (037) support cross-branch history browsing independent of either. Each installed
  method's templates are mounted per pack at `/Methods/<id>/templates` (045; layered
  over its active release and, for a flavor, its method's runtime since 091); `readTemplate`/`listTemplates` are GONE — they hardcoded BOS's own
  `.specify/templates` as THE template root, which is what made spec-kit unswappable.
  The `/Templates` alias is retired (046) — every reference resolves through `/Methods/<id>/templates`.
  It cannot reach BOS source or secrets. **Agent tool calls no longer go through this file**
  — they use the generic `file_*` tools against the VFS mounts registered in
  `src/lib/specs/spec-mount.ts` (`SpecFS` from `src/os/fs/spec-fs.ts`, a SEPARATE
  implementation with the same branch-coupled routing, plus its OWN `writable` gate on
  `requireWriteBackend()` — closed during this redesign: it previously had no writable
  check at all, so the agent's `file_write` could write to `bos-system-specs` whenever a
  feature branch was active, despite the app's own `/api/specs` route already refusing
  it): `/Specs/<store-id>` — ONE mount per discovered store, `user-specs` and every
  registered repository writable and branch-coupled, `bos-system-specs`
  (**read-only**) — plus `/Methods/<id>/templates` (read-only, one per method) and `/Docs` (writable, branch-coupled, backs
  `docs/`). A store rooted in a repo SUBDIRECTORY (`<repo>/openspec`) is mounted with its
  `repoOffset`; both spec-fs implementations must apply it, and `storeRepoRelative()` must
  use it rather than `path.relative(repoRoot, root)`, which walks out of the data dir for a
  symlinked store.
- **Spec model** — `src/lib/specs/types.ts` (framework-free) and
  `src/lib/specs/pipeline.ts` (recursively walks store → Project → arbitrary plain
  sub-folders → feature leaf, i.e. any directory directly containing `spec.md`; derives
  per-feature pipeline status, parses `tasks.md` progress, and `nextFeatureId(name,
  projectPath)` for `NNN-slug` numbering scoped to ONE Project, not the whole store).
- **History** — `src/app/api/specs/history/route.ts`: list every commit that touched a
  path (`gitfs/store.ts`'s `history({all: true})`, spans every branch) and read/restore any
  version by ref (`readFileAtRef` + a normal `writeFile`, so restoring is a new commit, not
  a hard reset). The GET side has no writability/branch gate of its own (read-only,
  needs neither); restore (`POST { path, ref, conversationId }`) is gated the same as any
  other write and lands on the conversation's active branch, which the route resolves
  (it once took a `branch` from the body — and the dialog never sent one, so every
  restore was refused). Surfaced in Build
  Studio's `HistoryDialog.tsx` via a file's right-click menu — which, per the store-level
  `writable` gate, never renders at all for a `bos-system-specs` file (right-clicking a
  system spec does nothing, not even a disabled "View history").
- **Tools** — the dedicated `spec_*`/`docs_*` tool family (previously
  `src/lib/assistant/tools/server/specs.ts`) has been retired and folded into the
  generic `file_list`/`file_read`/`file_write`/`file_edit`/`file_patch`/`file_search`/
  `file_grep`/`file_glob` tools (`src/lib/assistant/tools/server/files.ts`), with branch-coupling
  and store routing delegated to the VFS mounts (`src/lib/specs/spec-mount.ts`) instead
  of tool-layer special-casing — `specs.ts` is now an empty stub kept only as a
  breadcrumb. Build Studio reaches specs/docs/templates through these `file_*` tools at
  `/Specs/<store>/...`, `/Docs/...`, `/Methods/<id>/templates/...` like any other VFS path. Plus
  `dev_delegate` (`src/lib/assistant/tools/server/dev-delegate.ts`), built
  per-run so it forwards the parent event stream (nested-agent UI) and guards
  nesting depth — see [Sub-agents & delegation](assistant/sub-agents-and-delegation.md).
- **Agent** — seeded from `seed/agents/build-studio/AGENT.md` by
  `src/lib/agent/subagents/store.ts` (local; thin prompt; `tools` = `file_*` scoped to
  `/Specs`/`/Methods`/`/Docs` + `dev_delegate` + the `buildstudio_*` viewer tools).
  Reconciled three ways on boot via a `.seed-rev` stamp (`subagents/store.ts`): an
  untouched copy is updated in place, a locally edited one is left alone, and one
  dropped from `seed/` is archived. A stale local copy does NOT need a manual fix
  unless it was edited, in which case being left alone is the point.
- **Skill** — the "Build Studio" driver skill seeded in `skills/store.ts` `SEED`
  (`SKILL.md` triage + a reference per spec-kit step). **This is the extension point**:
  add references or companion skills. An external integration (e.g. a future GitLab
  integration) needs BOTH a skill (instructions) and a tool/MCP (the capability).
- **API** — `src/app/api/specs/route.ts`: `GET` groups(stores)+status / artifact
  (store-prefixed `path`, optional `branch` for a read-only draft read), `PUT`/`DELETE`/
  `PATCH` write. Every live read and every write carries the window's **conversation id**,
  and the route resolves that conversation's active branch itself (005 FR-012) — a request
  cannot name the branch it writes on; a write whose conversation has none is refused
  (`branch_required`). Spec promotion is branch-coupled to the code promote (020).
  Server-only; the app talks to it over `fetch`.
- **App** — `src/apps/build-studio/` (`manifest.ts` + `index.tsx`): a three-pane layout —
  spec tree (left) + pipeline strip & artifact view/edit (centre) + the embedded
  **agent chat** (right, `<AssistantChat agentId={buildStudioAgent}>`, per `012`/`013`).
  The agent is user-configurable in **Settings → Build Studio** (defaults to the
  `"build-studio"` agent); the app reads it on mount with `readConfigNamespace("build-studio")`
  (`src/lib/config/client.ts`). It used to fetch `/api/config/build-studio`, a route that never
  existed, so the setting never applied (`e2e/build-studio-configured-agent.spec.ts`); a setting it
  cannot read is said on the app's banner, and the chat then runs `"build-studio"`.
  The chat mounts only once that read has settled ("Loading the chat…" until then): a
  message sent while it was in flight used to run as `"build-studio"` whatever was chosen.
  The two side panes are resizable via `src/components/apps/ResizeHandle.tsx`
  (widths persisted in `localStorage`). `ResizeHandle` is a **system-level**
  component (any app can use it, not just Build Studio) with a drag-session
  contract every consumer inherits for free: the initiating pointer is
  captured on press (so the drag survives the pointer crossing an embedded
  iframe, e.g. an HTML mockup in the centre viewer), the session ends exactly
  once on either pointerup or pointercancel with identical cleanup, events
  from any other pointer are ignored, and size updates are coalesced to one
  per animation frame (the last pending one applied on release, not dropped).
  It sizes on either axis — `axis="y"` is the Assistant's message box grip
  (`ChatInputV2`) — with `getSize`/`setSize`, and `className`/`children`/`label`
  for its look — see the component's own header comment and
  `resize-handle-session.ts` (the pure, unit-tested state machine backing it)
  for the full contract (033-fix-pane-resize). The right (chat) pane's
  maximum width is viewport-aware, not a fixed constant: it's computed from
  the app root's measured content width minus the left pane's minimum and a
  center-viewer floor (see `CENTER_MIN_FLOOR` in `src/apps/build-studio/index.tsx`),
  and a persisted width outside the current valid range is re-clamped on load
  or window resize.
- **Agent app-control tools** — `src/apps/build-studio/agent-tools-v2.ts` declares
  `buildstudio_artifact_open` (show an artifact in the centre viewer — opens it but
  returns no content), `buildstudio_artifact_highlight` (scroll/highlight a heading
  anchor in the open artifact), `buildstudio_tree_refresh` (reload the tree), and
  `buildstudio_run_tests` as surface tools for the v2 embeddable Assistant; they mount
  while the app is open and are registered as capabilities in
  `src/lib/agent/capabilities-registry.ts`. `AgentTools.tsx` (`openSpecArtifact`/
  `refreshSpecTree` as `useCopilotAction`) is the equivalent for the retired CopilotKit
  chat path. Either way, these are frontend UI-control actions only — **distinct from
  the `file_*` tools** the agent uses to actually read/write spec content; opening an
  artifact in the viewer does not put its text into the agent's context, so always pair
  `buildstudio_artifact_open` with a `file_read` on the `/Specs/...`-prefixed path.
- **`buildstudio_run_tests` is branch-scoped** — `src/lib/specs/run-tests.ts`
  (the route is a thin delegate). An **item** is named by its store id alone
  (`item-<id>`): its spec is flat, and demanding a trailing feature segment is
  what made an agent invent one and write every artifact into a folder that does
  not exist. An item's run requires an active feature branch and a READY preview
  for it, and runs from **that branch's** copy of the item, resolved through the
  same `branchItemStoreRoot` every spec read and write already uses. Base is
  refused, in `BranchRequiredError`'s own words: base is the live deployment, a
  run there exercises code that is not what will be promoted, and its output
  lands in a checkout whose next merge it breaks. The child gets
  `BOS_PREVIEW_URL` (the **Supervisor's** origin — the only one that routes
  `/__supervisor/services/<id>/`) and `BOS_PIN_BRANCH`; sending the `bos_pin`
  cookie is the item config's job, since `request.newContext()` inherits neither
  cookies nor headers from `use`. "Ready" is verified first: an unready pin
  resolves to base *silently*, which is the one failure that looks like success.
  A **repo-rooted** store (a `user-specs` feature, whose e2e is BOS's own) is
  gated the same way and runs from that branch's **code worktree**, with
  `BOS_E2E_BASE_URL` set to the preview's own port — BOS's root
  `playwright.config.ts` reuses whatever is already listening, so without it a
  run finds base on :3000 and tests that, or starts `npm run dev` on base's port
  as a side effect. The item is addressed through the Supervisor and the repo
  store through the preview's port because they drive different servers: a
  service daemon's own HTTP, routed on that listener alone, versus the BOS app.

## The conflict pane (035)

Build Studio is also where a **git merge conflict** gets resolved — in any repo BOS
manages, not just the spec stores. When the reconciliation pipeline can't resolve a
conflict deterministically it escalates, and BS opens **by itself**: the topbar
subscriber (`src/components/desktop/ConflictLaunch.tsx`) launches this app with
`{ pane: "conflict", sessionId }` on the `com.bos.gitops.conflict.escalated` event,
which BS declares a UI handler for in its manifest.

While a session is active the pane **replaces the centre artifact viewer** (the left
spec tree stays for context) and the **existing right-hand chat** is re-pointed at the
session's conversation. That chat is the agent↔user channel — there is no second chat.
When the session goes terminal the centre reverts to the viewer.

The pane (`src/apps/build-studio/conflict/`) shows the status pill, the repo / branch /
rollback tag, the per-file decision chips, the conflicting-file rail, and a three-way
view (unified-with-markers, or 3-way columns) of the selected file. When the agent
parks on a question, the file it's waiting on goes amber in four places at once — the
pill, a banner over the file, the file row, and the decision card in the chat — and the
per-hunk controls (accept ours / theirs / keep both / edit manually / accept the agent's
suggestion) unlock. Answering from the pane and answering from the chat are the same
request. "Abandon & roll back" is available at any point and restores the repo to its
pre-reconciliation tag.

A browser refresh restores the pane: BS re-queries the session store on mount rather
than relying on the event.

**Settings → Build Studio** has a second dropdown, **Conflict agent**
(`build-studio.conflictAgent`, default `devops`), for which agent does this work. It is
read on every escalation, so a change takes effect immediately. The agent you pick must
have the `conflict_*` tools in its allowlist — the dropdown says so when it doesn't.

Full architecture: [`features/git-conflict-resolution.md`](features/git-conflict-resolution.md).

## Repositories (050)

A store's **kind** decides its binding scope and what a Project means in it —
see [repository-and-data-layout](./repository-and-data-layout.md#registered-repositories-050)
for registration, the `root` vs `repoRoot` split, and the one-level bound on the
repo walk-up.

The user-facing page is [Settings → Repositories](../usage/settings/repositories.md).

## Projects, and where a workflow may be bound (049)

"A project" is a **different object in each kind of repository**, and so is the
answer to "where does a method/workflow get chosen". These are two separate
questions — collapsing them produced two wrong designs before it was noticed.

| Repository kind | A project is | Bind at | Lifecycle |
|---|---|---|---|
| One of the user's marketplaces (`user-marketplaces/<m>`) | an **item** | each item | create only |
| BOS user specs (`user-specs`) | a **folder / module** | the **store** | create / rename / delete |
| BOS system specs | — | nowhere (read-only) | none |
| Arbitrary repo (`050`) | a **folder / module** | the **store** | create / rename / delete |

`user-specs` holds refinements to ONE product, so one pipeline governs all of
it. Its `037` folders remain — they are organisational grouping and
feature-numbering scope — but they are **not** binding points. A `method` or
`workflow` key in a `project.json` there is read, not honoured, and logged as
ignored rather than silently dropped.

### Creating one

Three tools, and the tree's context menus, share one implementation
(`src/lib/specs/lifecycle.ts`):

- `create_project(store, name, workflow?)`
- `rename_project(store, project, name)`
- `delete_project(store, project, confirm?)` — returns the unit count and
  refuses until confirmed, so an agent cannot skip the confirmation by not asking

Right-click a store row for **New project**; right-click a project row for
**Rename** / **Delete**.

**The user's marketplaces are one heading each** (071). The sidebar lists every
one of the user's marketplaces from `GET /api/marketplace/writable` — empty ones
included, since the heading is the only place a new app can be started — each
holding the item stores whose `marketplaceId` is that marketplace. A heading's
context menu reads **New app in <label>…**; it starts the branch with
`{ scope: "marketplace-item", marketplaceId: <that marketplace> }` (declared, never
asked) and `create_project` addressed by the marketplace's id, which
`lifecycle.ts` resolves to a store standing for that marketplace — refused if the
active branch is tied to another one. Adopting a spec from the Marketplace has no
heading to decide it, so when the user has more than one marketplace the branch
dialog's choice list becomes **Create it in** with one row per marketplace.

### Deleting a folder

A Project is not the only deletable container. Every **writable container** row —
`project`, a plain `dir`, and a `feature` leaf — carries a context menu with
**Delete…** (`containerMenuKind` in `src/apps/build-studio/tree-helpers.ts` owns
that decision, and its refusals: a file has its own menu, a read-only store gets
none, and a marketplace item's own row is an *uninstall*, not a folder delete).

Folders ride a second op pair on the same dispatch, addressed by
**store-prefixed path** rather than by project id — a plain `dir` is not a
project and has no id:

- `POST /api/specs { op: "describe-dir-deletion", path }` →
  `{ deletion: { label, path, units, files } }` — a read; fills the confirmation's
  count.
- `POST /api/specs { op: "delete-dir", path, confirm, conversationId }` — refused with
  **409** plus that count unless `confirm: true`, **including when the count is
  zero** (there is no fast-path for an "obviously empty" folder). It then applies
  the frozen-section gate (`assertEditablePath`) and removes the directory
  recursively through `specfs.remove`, committing on the active feature branch.

The store is derived from the path, never read from `body.store`, so a request
cannot name one store and a path in another. The bare
`DELETE /api/specs?path=` is deliberately **not** reused for folders: it carries
neither the count nor the unconfirmed-409 guard.

### When a delete is refused

Both outcomes of a delete are the same shape: **the dialog closes.** Failure
additionally posts its reason, once, to the app's persistent banner (above the
centre column, dismissible). The confirmation used to close only on success, so
a server-side refusal left the box up with the error appended and the Delete
button re-enabled — every click re-fired the identical failing request, which is
the "same warning box keeps appearing" loop from GitLab #53.

Where the tree already knows the refusal is certain — the active branch's scope
does not cover this store, so `group.liveBranch` is empty — **Delete… is
rendered disabled with the reason** instead of sending a request that can only
fail. Having *no* branch at all is not that case: it routes through the normal
branch-elicitation prompt, which is the only place a feature branch can be
created.

`workflow` names a framework's pipeline (`bmad`, `bmad:enterprise`, `openspec`)
and is accepted **only** where binding is per-project. A bare method id means
that method's default workflow, so every pre-049 `method:` binding still
resolves. An unknown name is refused with the available list; an ambiguous one
reports both providers.

**The workflow must be chosen at creation**, because it decides the primary
artifact's NAME — `spec.md` under spec-kit, `product-brief.md` under BMAD.
Binding afterwards leaves the first artifact written under the old marker, where
the new method does not discover it.

### Not supported, and why

Renaming a marketplace item is an install-identity change: the id is the
`data/system/<id>` symlink, the marketplace manifest entry and the app
registration. Deleting one is an uninstall plus a repository change. Both are
refused with that reason rather than approximated.

## Conventions

- A spec framework is a **method descriptor** (045), not code: phases, sections, leaf
  markers, artifact order and state labels are all data, and BOS ships spec-kit as one
  descriptor in exactly the shape a marketplace pack uses — there is no `builtin` branch
  in the pipeline. See [`method-packs.md`](method-packs.md) for the authoring reference.
  BOS's spec-kit pipeline, spec-kit · BOS (`spec-kit-bos`, 091), is upstream's own
  commands as skills plus BOS's preset and extension (UI design, design, review, test);
  its `.specify/` is the layered mount `/Methods/spec-kit-bos/templates`, and upstream's
  scripts are the `speckit_script` tool ([method packs](method-packs.md) → "spec-kit ·
  BOS"). Vanilla spec-kit's are upstream's own, installed into a repository's
  `.specify/`. Another pack's engine lives inside its installed item.
  The **constitution** is spec CONTENT and lives where the active descriptor says — for
  spec-kit, in the system store at `bos-system-specs/.specify/memory/constitution.md`,
  read cross-store for every store (`constitutionRoot: "system"`).
- Phase ids/labels/states come from the descriptor and are rendered by the client as
  received. There is no `PHASE_ORDER` or `PHASE_LABEL` in `src/apps/build-studio/` any
  more, and no compile-time union of phase names in `src/lib/specs/types.ts`.
- `implement` is ALWAYS a delegation to the Developer (Claude) — Build Studio never edits
  `src/`.
- Specs are repo content under `specs/`, versioned with BOS (distinct from installed-app
  content, which lives in GitFS).
- The legacy prose specs under `spec/` (singular) were migrated to `specs/`
  (spec-kit); the original prose remains in git history.

See `bos-system-specs/build-studio/001-build-studio/` for the spec/plan/tasks that drove this
feature (and `bos-system-specs/build-studio/037-project-layer/` for the Project layer itself).
