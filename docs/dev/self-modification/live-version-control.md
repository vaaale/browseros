# Self-modification: live version control (the Supervisor)

Spec: `specs/005-self-modification/spec.md`. User‑facing:
`docs/usage/versions/live-version-control.md`.

BOS can modify its own code **while running**. The **Supervisor** is the stable
control plane that makes this safe. It is **not** itself self‑modified.

---

## The Supervisor (`tools/supervisor/supervisor.mjs`)

A standalone, dependency‑light Node process (Node built‑ins only). Run with
`npm run supervisor`. It:

- Owns the **public port** (`BOS_PUBLIC_PORT`, default **8080**) and **reverse‑
  proxies** to internal `next start` instances. There are only two roles:
  - **BASE** — the current promoted code, **always** running on `BOS_PORT_BASE`
    (default **3000**), against canonical `data/`.
  - **PREVIEW** — zero or more feature branches can be built/running at the same
    time, each on a port drawn from a pool above the base port (`BOS_PORT_BASE+1 …
    +BOS_PORT_POOL_SIZE`, pool size default **20**) against an isolated data clone.
    A browser session views at most one preview at a time via its pin cookie.
- Serves a version‑independent control surface at **`/__supervisor`** (always
  reachable, even if a version's UI is broken).
- Proxies WebSocket **upgrades** (e.g. HMR) to the pinned version.

### Worktrees & data clones are branch-named

`base` is a singleton: a **detached** worktree at `bos-worktrees/base` checked out at
the base commit (detached so it never conflicts with the main checkout's own
checkout of `baseBranch`). A `preview` lives in a **branch‑named** worktree
(`bos-worktrees/<branch>`) with a branch‑named data clone (`bos-data-clones/<branch>`).
Keying by branch (a stable identity) rather than role keeps bookkeeping honest
across promotes and lets an orphaned preview be recovered after a restart.

### Spec stores are branch-coupled (020)

One feature = **one branch name across the BOS repo and every repository its
scope couples** (below). On provision/restore, each coupled store under `BOS_SPECS_ROOT` is mounted into the code
worktree at `specs/<store>/` as a **git worktree of that store** checked out on
the same `bos/<feature>` branch (created off the store's default when missing).
Real directories — no symlink for Turbopack to trip on — and new files reach the
canonical store through commits (shared object DB/refs). The BOS repo gitignores
`specs/`, so the candidate `git add -A` never stages the mounts. The Supervisor
commits the store worktrees whenever it commits the code worktree; promote
merges each store's feature branch into its default (after a `merge-tree`
pre-check that runs **before** the code promote's point of no return); discard
deletes the store branches. Version servers get an explicit spec root:
previews `<worktree>/specs` (+ `BOS_SPECS_SEED=0` — seeding is base's job),
base the canonical `BOS_SPECS_ROOT`. Base renders in-progress drafts from the
store refs (Build Studio draft nodes), so spec work is visible without
previewing the branch.

**How BOS reaches a branch's copy of a store** is one module,
`src/lib/specs/branch-route.ts`, shared by both doors into a spec store (Build
Studio's spec API and the VFS's `/Specs`, `/Projects`): it couples a store by
the same scope rule the Supervisor mounts by (below), reads and writes the
Supervisor's mount, and FAILS — naming the branch and the cause — when a store
the branch couples has no mount or `begin` failed; it never answers with base
in its place (038 FR-015). Without a Supervisor (standalone dev) a branch's copy
is a worktree of the store on the branch under `<specs root>/.worktrees/`, so a
write lands on the branch there too — never on the store's default branch. The
branch itself is the conversation's, resolved on the server; no request names
it (005 FR-012). See [Build Studio](../build-studio.md) → "One route, two doors".

### Which repositories a branch couples — its scope

A branch is created with a **scope** — what it is for — recorded in
`data/system/branch-scopes.json` (`src/lib/specs/branch-scope.ts`), and the
Supervisor's `coupledReposFor` (`tools/supervisor/lib/coupled-repos.mjs`) reads it
to decide what to mount, promote and discard:

| Scope | Couples | Prefix |
|---|---|---|
| `bos-core` | BOS's source + `user-specs` | `bos/` |
| `marketplace-item` (`marketplaceId`, optional `itemId`) | BOS's source + **the one** marketplace of the user's named by `marketplaceId` | `bos/` |
| `repository` (`repoId`) | that registered repository only | `prj/` |
| none recorded | BOS's source + `user-specs` — **no** marketplace | `bos/` |

A store that is not writable (`bos-system-specs`) is never coupled. An unscoped
branch couples no marketplace (071): with several there is no "BOS's own" one, and
branching one nobody chose puts work where nothing promotes it.

**One function decides a scope**: `resolveBranchScope` in
`src/lib/agent/start-feature-branch.ts`, and `startFeatureBranch` records it (the
prefix follows from the scope; there is no parameter to say otherwise). Its callers
— `POST /api/assistant/feature-branches` (the chat's branch card and Build
Studio's dialog), `gitlab_start_feature`, and self-heal — share its rules:

- an **existing** item goes to the marketplace it lives in (`marketplaceOfItem`); a
  `marketplaceId` that disagrees is refused, naming where it lives — move it first;
- a **new** item goes to the named marketplace; with none named, to the only one;
  with several, the answer is **ambiguous** — the route returns 409 with the
  choices and the card shows a picker, GitLab triage asks on the issue — never a
  guess;
- with no marketplace at all, it is refused, pointing at Settings → Repositories.

Writes on a branch read the scope too: `itemWriteTarget`
(`src/lib/devharness/branch-data-root.ts`) puts an item write in the scoped
marketplace — refused for a branch that is not a `marketplace-item` one, for an
item that lives in another marketplace, or when that marketplace is not mounted
for the branch — and `branchItemStoreRoot` (`src/lib/dev/spec-fs.ts`) does the same
for an item's spec. No write tool takes a marketplace argument.

### The branch's marketplace is branch-coupled too

Each of the user's marketplaces, `dataDir()/user-marketplaces/<id>` (a real GitFS
repo, `src/lib/gitfs/store.ts`), is part of `data/` that is **not** just cloned
with everything else (`docs/dev/self-modification/data-isolation-datafs.md`). A
plain clone would leave it a disconnected, un-branched snapshot — anything
installed into it during a preview would silently vanish on promote (Promote is
code-only for the data clone). Instead the marketplace a `marketplace-item` branch
is scoped to is mounted the same way a spec store is: a git worktree of
`<canonicalData>/user-marketplaces/<id>`, checked out on the same `bos/<feature>`
branch, placed at `<dataDir>/user-marketplaces/<id>` — inside the data **clone**,
not the code worktree, since (unlike specs) nothing overrides where a marketplace
lives; `dataDir()/user-marketplaces/<id>` already always resolves there. The other
marketplaces stay the clone's plain copies, never branched. `mountCoupled` mounts
it on provision/restore and links the code worktree's own
`data/user-marketplaces/<id>` at the mount (`linkMarketplaceIntoWorktree`,
`preview.mjs`), so a developer sub-agent writing to that natural relative path
writes into the coupled worktree; `promoteCoupled`/`discardCoupled` merge/drop the
branch right alongside the spec stores, before the clone itself is discarded. A
`merge-tree` pre-check runs before the code promote's point of no return, same as
specs. Discarding a branch that has no preview record drops the branch from
**every** one of the user's marketplaces that has the ref — a ref is proof it was
coupled there.

A marketplace is coupled exactly like a spec store: one feature = one branch
across the BOS repo and every repository its scope couples. It used to carry a
SECOND branch scheme — `appBegin`/`appPromote`/`appDiscard`, which checked its
primary checkout out onto an `app-candidate` branch **in place** so a draft app
could be installed straight on BASE with no code preview. That required a
`liveCheckoutOwners` registry so a concurrent promote wouldn't flip branches on
the exact directory BASE was live-serving from mid-request. It is **retired**:
there is one scheme over each marketplace now, so a promote merges directly into
the checked-out default branch, falling back to plumbing (`merge-tree` write-tree +
`commit-tree` + `update-ref`) only for the one genuine case left, a detached
HEAD.

**Moving an item between marketplaces is the one exception**: `moveItem`
(`src/system/items/move.ts`) commits directly to both live repositories with no
branch, because it changes no code — and it is refused while a branch is scoped
to the item. See [Installed apps](../apps/installed-apps.md#moving-an-item-to-another-of-your-marketplaces-071).

#### A coupled repo's canonical checkout is live — promote COMMITS it, never resets it

Unlike the BOS code checkout (where nothing legitimate lives, so the safety gate
`reset --hard`s it), each of the user's marketplaces is written into by the running system:
installing an item symlinks `data/system/<id>` → `data/user-marketplaces/<m>/items/<id>`
(035), so every agent edit and e2e run against an **installed** item lands in the
canonical checkout, uncommitted. Two consequences, both enforced in
`commitCoupledPrimary` (`tools/supervisor/lib/coupled-repos.mjs`):

- **Promote commits that tree before it pre-checks or merges.** `git merge`
  refuses outright when it would overwrite a dirty file, and a refused merge
  leaves no `MERGE_HEAD` — so the failure surfaces as a bewildering
  `git merge --abort` error, not as "your merge didn't run". And the
  `merge-tree` pre-check reads the object store only: uncommitted edits are
  invisible to it, so without the commit it clears a merge that then fails on
  the far side of the point of no return. The commit happens in promote's
  pre-flight (`promote.mjs`), where a conflict can still stop everything safely.
- **It commits; it must not reset.** That dirt is the user's item work.
- **Tracked edits only (`add -u`).** What else lands in these trees is build and
  report output — `.test-results/` in an item, an untracked `dist/` with a
  `.wasm` and a `.glb` in one real spec store — and `pushCoupledBase` would push
  it to the user's own remote. An untracked file that genuinely blocks the merge
  fails loudly and by name instead, which is where a human decides whether it is
  junk. Those paths are reported, never committed.
- On a detached HEAD the plumbing path never touches the working tree, so
  nothing is committed there — a commit made on a detached HEAD would belong to
  no branch.

#### A coupled base is fast-forwarded before the merge, never rebased

The code base is synced with `origin` before every promote; a coupled repo's base
now is too. In promote's pre-flight — before the conflict pre-check, while
nothing is irreversible — `syncCoupledBase` (`coupled-repos.mjs`) fetches the
repo's **autoPush** remote (the one the auto-push that follows will target) and
calls `fastForwardFromAutoPushRemote` (`push.mjs`):

| base vs. remote | what happens |
|---|---|
| same, or **ahead** | nothing — the push publishes the local commits |
| **behind** | fast-forwarded (`merge --ff-only` on the checkout, `update-ref` on a detached one) |
| **diverged** | left exactly where it is, with a promote **warning** before the merge |
| fetch failed | a warning naming the cause; the merge proceeds on the base as it was |

It never merges, rebases or resets. Without it, a promote merged onto whatever
the canonical checkout last saw: the two spec stores share one repository, so
when another clone pushed, a feature carrying a spec created a real divergence
its auto-push could never get past.

`pushWithRecovery` also tells **behind** from **diverged**: a local branch that
is an ancestor of the remote has nothing to publish, so a rejected push of it
returns `{ upToDate: true }` and is recorded as a success with nothing pushed —
it used to report "local and the remote have genuinely diverged" (prod
user-specs, 2026-10-16).

#### Base runs the promoted items' new code at once

An installed item is a link into one of the user's canonical marketplaces, and the promote moves
that checkout — the fast-forward above, then the merge — in the Supervisor's
process, after `deployToBase` has already (re)started base, or, for a reused
base, never restarted it. Base loaded the items' plugins at its boot, so it went
on running the old code: an item's app, served from disk, was new and its
plugin was not. Once the coupled repos have landed, the Supervisor tells base
which moved — `announceMovedItems` (`tools/supervisor/lib/item-update-client.mjs`),
`POST /api/items/update { filesystem: <marketplace id>, from }` (a marketplace's GitFS id is its folder name) with the commit the
checkout was at before the promote touched it — and base runs the after-move
half of **the item update** (`updateItemsMovedFrom`, `src/system/items/update.ts`):
the changed items' agents re-seeded, every plugin that marketplace hosts reloaded,
changed services restarted. Only a coupled marketplace (`kind: "marketplace"`) is
announced; no other coupled repo can host an installed item. New code that failed to load comes back as a promote
**warning** naming it; a base that is not running is told nothing, because it
loads every plugin when it starts (`tests/supervisor/promote-updates-coupled-items.test.mjs`).

#### A promote reports per repo, in three states

`promoteCoupled` returns `{ merged: true, target, push }`, `{ merged: false,
nothingToMerge: true }` (this branch never touched this repo — the ordinary
case, not a failure), or `{ merged: false, target, reason }`. A branch that
EXISTS but whose tip the base already contains — a source-only feature still
couples user-specs and gets a branch there that is never written to — is
`nothingToMerge` too: the spent branch is deleted and nothing is pushed. It used
to run `git merge` ("Already up to date"), log "merged … onto master", and push. It reaches the
promote response as `coupled[]`, a structured field beside `dataLossWarnings`
for the same reason: a line in `warnings: string[]` cannot tell the UI "the code
promoted but the marketplace did not" apart from "a worktree cleanup printed
something".

That is what `promoteAlert` (`src/lib/supervisor/client.ts`, used by **both**
promote call sites) reads to decide its headline. A promote where a coupled repo
did not merge says **PARTLY PROMOTED**, names the repo, and states that its
branch is intact — it does not say "Promoted" with a footnote. The feature branch
is deleted only once `merge-base --is-ancestor` says the work actually landed:
"no conflict found" after a failed merge means the merge never ran, not that it
succeeded.

#### One function deletes a merged branch, another discards one

Every "delete after merging" site in the Supervisor goes through
`deleteMergedBranch` (`tools/supervisor/lib/gitutil.mjs`): it asks git before
deleting and records a refusal rather than going quiet, because a caller that
hears nothing concludes the cleanup worked. Discard keeps its own, deliberately
unconditional `deleteBranchForDiscard` — destroying unmerged work is the whole
point there — and the two have different names so a reader can tell at the call
site which was meant. The rule used to live in the reviewer's head at each of
the four call sites, which is how two branches were deleted after merges that
had not happened: each was fixed at the door it was found at, and the house had
no lock.

### Per-session routing (pin cookie)

`pinnedVersion(req)` reads the `bos_pin` cookie — `preview` or a **branch name**. A
pin is honored **only while the preview is `ready`**; a still‑building, failed, or
**dead** preview falls back to `base` (never a 502). So previews are per‑session;
everyone else stays on `base`.

### Lifecycle (code)

- `beginPreview(branch)` — provision (or **resume**) the preview worktree for the
  developer agent to edit. `branch` is mandatory and must match
  `bos/<kebab-name>` with one to four lowercase dash-separated segments. An
  existing branch is checked out **with its history**; a missing branch is created
  from the source remote's tip when base is behind it, else from base's commit
  (`pullBaseBeforeNewBranch` fetches and answers `{ from, warning }`). It never
  moves the live checkout: that is what base's running server was built from. (Re)mounts the spec-store worktrees on the same branch. Does **not**
  build.
- `buildAndStart(v)` — **stop any existing server for this version first** (so a
  rebuild never collides on its port), commit the spec-store worktrees + the code
  worktree, `npm run build`, start
  `next start -p <pooled port>`, then **health‑gate** via `/api/health`
  (`waitHealthy`, ≤120s). Before building, the Supervisor checks that the live
  checkout is still clean and on the base branch. If the developer harness touched
  the live checkout, the Supervisor restores it and fails the candidate instead of
  reporting a misleading ready preview. State → `building` → `ready` | `failed`.
- `activate(branch)` — toolbar selection. Base clears the pin. An already-`ready`
  preview can be pinned immediately by the UI; missing/not-built/stopped previews
  are provisioned and built in the background while the current request keeps
  serving base.
- `stopPreview(branch)` — **Stop**: kill its server (awaiting exit) but keep the
  worktree, data clone, and feature branch so the work can be resumed.

  **"Awaiting exit" means the whole process group** (`stopProc`). A version is
  `npx next start` — npm → sh → next-server in one group — and the Supervisor
  holds only the leader, npm, which dies within milliseconds of SIGTERM.
  next-server shuts down gracefully and waits for open requests, so a browser's
  event stream through the proxy keeps it alive. `stopProc` therefore waits
  until the leader has exited **and** the group is empty, and SIGKILLs the
  whole group after a 5 s grace. Waiting on the leader alone orphaned the old
  base and the old preview on every promote; the orphaned base kept the
  scheduler's daemon lock, so scheduled jobs ran pre-promote code.
- `discardPreview(branch)` — **Discard**: kill the server, remove worktree + data
  clone, and delete the feature branch — in the BOS repo **and** every spec store.
  Promote also destroys the preview after the branch is merged.
- `promote()` — **safe ordering**: do every fallible step while base still serves,
  advance the base ref **last**:
  1. Put the main checkout through the **shared** safety gate
     (`assertRepoIntegrity("promote")` — the same one startup and every build
     use: it restores a dirty base and reports what it cleaned), then verify the
     post-condition and refuse if anything survived the restore; commit + `merge-tree`-pre-check the spec-store
     branches (a spec conflict fails the promote here); make the preview a clean descendant of base in
     its own worktree (FF: nothing to do; non‑FF: `mergeTreeConflicts` pre‑check →
     rebase → rebuild + re‑health‑gate, else surface the conflicting files).
  2. Stop old base (**await exit**), start the candidate's code on `BOS_PORT_BASE`
     against **canonical** data, health‑gate THERE. On failure → restart the old
     base; **the base branch was never moved**.
  3. Point of no return: `git merge --ff-only` the base branch, **tag**
     (`bos/v<yyyy-mm-dd-hh_mm_ss>`), optional push
     (`BOS_PUSH_MODE=auto-on-promote`).
  4. Adopt the swapped server as base, merge each spec store's feature branch into
     its default (dropping the store branch), detach the worktree off the
     (now‑merged) feature branch, delete that branch, drop the preview's data clone.
  There is **no `rollback`** action (a tag is left on every promote as a durable
  anchor for a future rollback feature).
- Boot runs the **data migrations** first (`runDataMigrations`,
  `tools/supervisor/lib/data-migrations.mjs`) — every later step reads the data
  they move; a failure stops the Supervisor, naming the step. Today that is 071's
  move of `data/user-apps` to `data/user-marketplaces/user-apps` across canonical
  data, every data clone and worktree (see
  [Repository & data layout](../repository-and-data-layout.md#the-071-migration-datauser-apps--datauser-marketplacesuser-apps)).
  It then runs four reclamation passes in this order, and each depends on the one
  before it:

> **Why the gate, not a second check.** Step 1 used to be its own dirty-check
> that hard-FAILED with a porcelain dump, while `assertRepoIntegrity` — used at
> startup and before every build — RESTORES. Two implementations of one policy,
> sharing only `meaningfulDirtyLines`: promote refused over dirt the build one
> step later would have cleaned. In production an agent's `run_command` left a
> scratch Playwright config in `/app`, and the promote hours later failed naming
> a file nobody remembered creating. Nothing legitimate lives in the base
> checkout — that is what worktrees are for — so promote now cleans it, **says
> what it cleaned** (silently discarding would be the workaround), and still
> refuses if the restore did not work.

  | pass | driven by | reclaims |
  |---|---|---|
  | `reconcileWorktrees()` | `git worktree list` | registered worktrees, **safety-committing** a dirty one first |
  | `reconcileFeatureBranches()` | `git branch --merged` | `bos/*` branches with nothing base lacks, not checked out, not a live preview, **and whose work is in BOS's source** |
  | `reconcileWorktreeDirs()` | the directory | worktree dirs git has disowned, whose branch is gone |
  | `reconcileDataClones()` | the directory | clones whose branch is gone, and `*.provisioning` debris |

  The safety commit in the first pass is what makes in-flight work *unmerged*,
  and therefore untouchable by the second.

> **"Merged" is only evidence for a branch that commits to BOS's source.** A
> `repository`-scoped branch (a registered project) and a `marketplace-item`-scoped
> one both put their work somewhere else — the project's own repo, and
> the scoped marketplace — so they carry no BOS commits *by construction* and are
> permanently, meaninglessly "fully merged into base". `reconcileFeatureBranches`
> asks `externalWorkScope()` (coupled-repos.mjs) and keeps them; that function is
> the single place the judgement is made, and **a new scope kind must go there
> and decide**. It used to be a `kind === "repository"` test inlined in the
> reclaimer, which is why, from one `branch-scopes.json` holding both,
> `bos/playable-core` survived every boot while `bos/okf-summary-path-fix` was
> deleted mid-session — with its 1.2 GB data clone two seconds later — during a
> routine source update. Re-created on next use, it was eligible again
> immediately: the loss repeated on every restart rather than being a one-off.

  The two **directory-driven** sweeps
  run last so a branch reclaimed above loses its worktree and its clone in the
  same boot rather than leaving debris for the next one.

  Registration-driven and directory-driven are both needed. `git worktree list`
  stops reporting a directory the moment `<repo>/.git/worktrees/<name>` goes
  away — a re-clone of `src/`, a pruned registration — so the first pass cannot
  see it at all; seventeen such directories, each a full source tree plus a
  node_modules copy, survived every manual cleanup on a production box. The
  directory sweep answers "is there a branch for this?" instead of "does git
  admit to it?".

  Then `restorePreviews()` scans
  `bos/*` branches and **registers** each as a branch-owned preview record in
  state `not-built`. Runtime state is reconstructed, not persisted. The
  Supervisor does this before starting base and listens for loopback `GET`
  requests to `/__supervisor/state` and `/__supervisor/branches` so that
  base's self-heal reconciliation can read the registry during boot. Other
  admitted requests receive `503` until startup completes. This does not
  bypass the normal front-door checks.

  **Registration is free; provisioning happens on first use.** A restored record
  carries `provisioned: false` and has no worktree, data clone or port until
  something actually asks for the preview, at which point `provisionPreview()`
  materializes it in place. This used to be eager — every `bos/*` branch got a
  full worktree (source tree + a ~1.1 GB `node_modules` copy) and a full data
  clone on every Supervisor start, for previews nobody had asked for. With 21
  abandoned branches and an 8.5 GB data dir, one restart tried to copy ~200 GB
  and filled a 155 GB production disk mid-copy.

  Consequences worth knowing when touching this code:

  - **Never read `previews.get(branch)` when you need a working directory.** A
    dormant record is in the map with `worktree: null`. Go through
    `provisionPreview()`, which returns an already-materialized preview
    instantly and materializes a dormant one. `buildPreview` and the `/build`
    route were both `previews.get(...) || provisionPreview(...)`, which
    short-circuits on exactly the record that needs provisioning.
  - `liveBranch()` and `previewChanges()` answer for a dormant preview without
    provisioning it — from the branch ref rather than a worktree.
  - Materializing a *restored* record mounts every coupled repo, which is what
    the old eager restore did inline.

  See `tests/supervisor/preview-restore-lazy.test.mjs`.

### App content (GitFS, no extra port)

App/item content lives in the user's marketplaces
(`<canonicalData>/user-marketplaces/<id>` — the install target for every item they
author, apps included). The one a feature branch is scoped to is branch-coupled: it
mounts as a worktree on that branch and is promoted or discarded with the
branch's code. There is no separate app-only candidate, and no
separate "Promote app"/"Discard app" control. See
[Installed apps](../apps/installed-apps.md).

### Control endpoints (`/__supervisor/...`)

`state` · `branches` · `preview-changes` (alias `next-changes`) · `logs` · `pin` ·
`begin` · `build` · `activate` · `promote` · `promote-status` · `base/redeploy` ·
`stop` · `discard` · `push` · `items/relink` (071: after an item move, point the
data clones' install links at the item's new folder; both paths must be inside
`<canonicalData>/user-marketplaces/`).

**Base's checkout moves only through a redeploy.** `redeployBase` (`base.mjs`)
is the one step that makes base *serve* the commit its checkout is at: regenerate
the app registry, `npm install` if deps changed, stop, rebuild (`prod`) or
restart (`dev`), and health-gate. A `reused` base is not restarted; instead it
reports `needsRestart` when deps or config changed. Promote's merge goes
through it, and so does `base/redeploy` (`redeployBaseToHead`), which a
Settings → Repositories Pull of BrowserOS's own source triggers. That Pull
answers `redeployBase: true` (`remote-sync.ts`), and the Pull dialog calls
`base/redeploy` from the **browser** (`redeployBaseAndWait`), because the
redeploy stops base, and base is what answered the Pull. Before this, a Pull
fast-forwarded `/app` under a `next start` base and nothing rebuilt it. Base
went on serving the old build while git named the new commit (an app's Voice
button, waiting for a push the old voice broker never sent, did not appear).

`promote` and `base/redeploy` are background jobs: the POST answers `{ jobId }`
at once, and `promote-status?jobId=` reports any job's state. The name is
older than redeploys and stays, because the Supervisor does not hot-reload, so
new BOS code may be polling an older Supervisor.
`state` reports `base`, `preview`,
and **`serving`** (which version the pin routes THIS session to) so
the UI can tell "previewing" from "a preview exists but you're still on base".
`branches` lists **all** git branches (so an orphaned `bos/*` preview can be
re‑selected). `preview-changes` lists the preview's changed files (committed in its
worktree) so an assistant's `gitStatus` isn't fooled by a clean main checkout.

### Key env vars

`BOS_PUBLIC_PORT` (supervisor, default 8080), `BOS_PORT_BASE` (base, default 3000),
`BOS_PORT_POOL_SIZE` (preview ports above base, default 20), `BOS_BASE_BRANCH`,
`BOS_WORKTREES`, `BOS_CANONICAL_DATA`, `BOS_DATA_CLONES`, `BOS_PUSH_MODE` (`manual` |
`auto-on-promote`), `BOS_REMOTE`, `BOS_HEALTH_TIMEOUT_MS`, `BOS_ACTIVE_REUSE_PORT`
(dev: reuse a running `npm run dev` as base). The Supervisor passes
`BOS_CANONICAL_DATA` to every child so code can find canonical runtime data when a
preview is running from a throwaway clone.

---

## The app side (`src/lib/devharness/supervisor.ts`)

A thin client, **active only when `BOS_SUPERVISOR_URL` is set** (otherwise every
call is a no‑op). Source-edit developer harness runs refuse to proceed without the
Supervisor, so BOS never falls back to in-place self-modification of the live
checkout:

`supervisorEnabled`, `supervisorState`, `supervisorNextChanges(branch)` (→
`preview-changes`), `supervisorBegin(branch)`, `supervisorBuild(branch)`,
`supervisorAppBegin/Promote/Discard`.
The Claude runner (`claude-runner.ts`) uses `begin`/`build` to provision and gate a
**code** preview, then appends a note telling the user the change is a **preview**
(Preview → Promote), not the base; app installs use the `app-*` flow for a
**content** candidate. See [Sub‑agents](../assistant/sub-agents-and-delegation.md).
`gitStatus` (`/api/system/git`) folds in `supervisorNextChanges` so a delegated edit
shows up even though it's committed in the worktree, not the main checkout.

### Active feature branch

A delegated dev task is owned by an explicit feature branch, not an opaque branch
key. Assistant conversations persist `activeFeatureBranch` in
`data/vfs/Documents/Chats/<id>.json`; the Assistant app header exposes an **Active
feature branch** selector plus a `New feature branch...` action. Branch creation is
server-side and enforces `bos/<kebab-name>` (one to four lowercase dash-separated
segments).

`runClaudeAgent` refuses source edits unless the caller has resolved a valid active
feature branch. The public LLM tool schema does **not** accept a branch parameter;
`/api/subagents/delegate` resolves it server-side from the conversation it names
(`conversationId`) and refuses a request that names a `featureBranch` itself — automation
passes the conversation, never a branch. With no active branch, the harness fails before Claude/OpenCode/MCP is
spawned, so it cannot edit the running checkout by accident.

### UI

`src/components/desktop/VersionControls.tsx` (Topbar) reads `/__supervisor/branches`
+ `/state` and drives branch-owned `activate`/`pin`/`stop`/`discard`/`promote`
(+ the app candidate). The topbar shows a prominent centered **BASE** or
**PREVIEW** marker and a dropdown containing the actual base branch name plus all
git branches. Selecting a non-running feature branch immediately shows
`building <branch>...` and disabled controls while the build runs; selecting an
already-ready preview switches to it immediately. **Stop** stops the preview server
but keeps branch/worktree. **Discard** deletes the branch/worktree. **Promote** is
available for stopped/not-built previews and builds first if needed. A **Log** button
opens recent Supervisor logs. Control failures are **surfaced inline**, never
silently swallowed — the background polls' too (a log that failed to load says so,
and a failing state poll shows its error until the next success).

**Spec reconciliation (093).** `buildAndStart` (`build.mjs`), the one build path,
sends base a notice once the candidate is committed — `notifySpecReconciliation`
(`lib/spec-reconcile.mjs`): `POST /api/specs/reconcile { branch }` — the branch
and nothing else. Not awaited and never fatal to the build: a refusal or a down base
is logged. Base works out the repositories itself (`reconcile/repos.ts`): BOS's
source, every spec store the branch's scope couples (`branchCouplesStore` in
`branch-route.ts`, the rule base shares with `coupledReposFor`) and, for a
marketplace-item branch, its marketplace — each compared from what its main checkout
has checked out to the commit `refs/heads/<branch>` names there, every ref resolved
to a commit and passed after `--end-of-options`. A caller's `repos` is refused, and
`branch` must be a `bos/*` feature branch on POST and GET: the route once took
`{ id, root, base, head }` from anyone, which ran git in any directory with any
option. Base (`src/lib/specs/reconcile/`) runs the Architect Reviewer headless on
the branch's diff, in a conversation on the branch (so it reads the branch's specs),
under a read-only tool ceiling (`reconcile/run-tools.ts`, `runSubAgent`'s
`toolPolicy`): spec and BOS-source reads and the review skills — no write,
delegation or memory, and `file_*` reads only under `/Specs` — since its task
carries text whoever changed the branch wrote;
one run per branch and the base and feature commits in each repository (`key`):
changed commits supersede a running review (its late answer is discarded by
`runId`). `force` (the bar's Reconcile again) reruns at the current commits. The reply is the report: `## Spec
updates` (`### [agreed] …` / `### [needs you] …`), `## Questions`, `## Code
findings`. All three sections are required, with one heading per finding or
`None.` for an empty section. `parseReport` (`report.ts`) rejects incomplete
reports instead of counting them as clear. The result is kept in
`data/reconcile/<branch>/{state.json,reconcile.md}`: a report about a
branch, never promoted. The bar's **Specs** item (`SpecReconcile.tsx`,
`spec-reconcile-view.ts`) reads `GET /api/specs/reconcile?branch=`. Promote uses
the same review endpoint after preparing the candidate. Coupled conflict
resolutions land in the candidate worktree; base sync only brings in existing
base changes. The Supervisor waits for a complete, clear report and verifies
the exact source and coupled commits before landing them. A failed review,
unresolved finding or incomplete diff blocks Promote. The reviewer is read-only;
the user addresses findings on the feature branch. The Versions Settings tab (`self-modification` namespace,
`VersionsTab`) surfaces the same branch-owned operations. **Push** is exposed on the
`/__supervisor` page.

---

## `/api/health`

`waitHealthy` polls `/api/health` (returns `{ ok: true }`) to gate a version before
it serves / is promoted. Keep this endpoint cheap and dependency‑free.

---

## Invariants for the developer agent

- Work on a **feature branch**; promote fast‑forwards it into base.
- Under the Supervisor, edit **only the preview worktree** (the harness `cwd`).
  Editing the main checkout in place leaves it dirty, which makes a later **Promote
  fail** its clean‑base precondition. `gitStatus` reports the preview, so a clean
  main checkout means the change is already in the preview — don't re‑apply it.
- **Promote is code‑only** — canonical `data/` carries over; the preview clone is
  discarded. Keep `data/` schema changes **backward‑compatible**.
- Don't make the Supervisor depend on app internals — it's the trusted kernel.
