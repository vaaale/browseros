# Method packs — authoring a spec framework for BOS

*(045-method-pack-layer)*

BOS drove GitHub spec-kit exclusively until 045: its nine phases were a
TypeScript union, the phase strip hardcoded their labels, `spec.md` was the
leaf marker in four separate places, and `.specify/templates` was *the*
template root. A different framework — OpenSpec, BMAD — could not be expressed
without changing BOS's source.

Now a framework is **data**: a `MethodDescriptor`. BOS ships spec-kit as one,
in exactly the shape a marketplace pack uses, and evaluates both through the
same code. There is no `builtin` branch in the pipeline.

## The descriptor

`src/lib/specs/method/types.ts` is the authority; this is the shape and the
reasoning.

```jsonc
{
  "schemaVersion": 1,
  "id": "openspec", "label": "OpenSpec", "version": "1.13.0",

  // What counts as a unit, and where. `leafMarker` is what BOS writes when it
  // creates a unit; `alsoLeafMarkers` are what the framework's OWN tooling
  // writes first (081) — `openspec new change` writes `.openspec.yaml`.
  "sections": [
    { "rel": "changes", "kind": "active", "leafMarker": "proposal.md",
      "alsoLeafMarkers": [".openspec.yaml"], "numbering": "none" },
    { "rel": "specs", "kind": "truth", "leafMarker": "spec.md", "numbering": "none" },
    { "rel": "changes/archive", "kind": "archive", "leafMarker": "proposal.md",
      "alsoLeafMarkers": [".openspec.yaml"], "numbering": "none",
      "terminal": true, "terminalLabel": "Archived" }
  ],

  "constitution": "config.yaml",
  "constitutionRoot": "own",

  "artifacts":     [{ "id": "proposal.md", "generates": "proposal", "requires": [] } /* … */],
  "artifactOrder": ["proposal.md", "specs", "design.md", "tasks.md"],

  "phases": [ /* see below */ ],
  "stateLabels": { "done": "Done", "pending": "Available", "blocked": "Blocked", "na": "—" },

  "templates": "templates",
  // Where its specs live inside a repository (050), and the files that show a
  // repository is already laid out for it (081): a marker wins over a bare
  // `storeRoot` folder, which counts only when no other method's is there too.
  "storeRoot": "openspec",
  "detect": ["openspec/config.yaml", "openspec/specs", "openspec/changes"],
  "driverSkill": "openspec-bos",
  "agents": []
}
```

`stateLabels` is what the method calls each state; the states themselves are fixed. Every unit is sent to Build
Studio with the labels and the graph of the descriptor it was evaluated with (`Specification.stateLabels`,
`Specification.graph`, 088): its own, where the method supplies one per unit (085), else its store's. Its phase
graph therefore names states in that method's words, whatever method the default store uses.

`Specification.graph` is `workflowGraph`'s edges, and per phase whether it is `optional` and the `artifact` it
wrote: the first unit-scoped file the phase `generates` that exists in the unit. A glob or a store-scoped artifact
gets none, so a click never opens nothing. A unit with `phasesError` has an empty graph. Build Studio lays it out
with `layoutPhases` (`src/lib/specs/method/phase-layout.ts`): a phase one column after the latest of its sources, a
standalone one after the phase declared before it, only edges from an earlier-declared phase moving anything (a
derived flow edge may point backwards); collapsed, each column shows its phase on the longest path. The edge colours
are the Workflow tab's (`workflow/edge-style.ts`). A file opened in an app belongs to its nearest unit: the app itself
for a one-spec app, or the change it sits in for an app whose method keeps its units in sections (`featureIdOf`).

### A terminal section is read-only through every door

`terminal: true` freezes a section: BOS stops evaluating phases there, and
**spec-fs refuses every write into it** — write, edit, patch, remove and both
ends of a rename, in both spec-fs implementations, and therefore every tool and
route (081). The one writer is the framework's own tooling: OpenSpec's archive
skill moves a change in from a `run_command` shell.

### One binding key

A store's or Project's binding is `workflow` (051), which supersedes `method`.
`bindingOf(manifest)` (`stores.ts`) is the one reader, and `setMethodBinding`
writes `workflow` and drops `method` (081).

### Phases are ordered clause lists, not booleans

Each phase declares `rules[]`, evaluated **in order, first match wins**. If no
rule matches, the phase is `blocked` when a `requires` edge is unsatisfied,
otherwise its `else` (default `pending`).

```jsonc
{
  "id": "tasks", "label": "Tasks", "requires": [],
  "rules": [
    { "when": { "kind": "exists", "file": { "rel": "tasks.md" } }, "then": "done" },
    { "when": { "kind": "exists", "file": { "rel": "design.md" } }, "then": "pending" }
  ],
  "else": "na"
}
```

Order is semantic. A "done" clause must precede the weaker "in progress"
clause, or the stronger evidence is never consulted.

### `requires` edges are usually the wrong tool

It is tempting to wire phases into a linear chain. Spec-kit declares
`requires: []` on **all nine** and puts its gating in the clauses instead,
because the edges change output at scale: `converge requires implement` flips
120 of 132 real features from `na` to `blocked`, since `implement` is `done` on
only 12. Reach for an edge only when a phase is genuinely *unreachable* until
another completes — not merely "usually comes after".

Edges are consulted **last**, after the clauses. A phase whose artifact
demonstrably exists reports on that evidence rather than on its predecessors.

### Predicates

| Predicate | Meaning |
|---|---|
| `exists` | present in the directory **listing** |
| `nonEmpty` | present **and non-empty** — an empty file is not evidence |
| `contains` / `notContains` | substring of the file body |
| `checklist` | `- [ ]` / `- [x]` items, quantifier `all` / `any` / `none` |
| `containsUnitId` | the file mentions this unit's id |
| `dependsOn` | another phase resolved to a state |
| `set` | quantify an inner predicate over a glob |
| `count` | how many files match a glob |
| `all` / `any` / `not` | boolean combinators |
| `manual` | always true — BOS cannot observe this phase; pair with `then: "na"` |

Two traps worth stating outright:

- **`exists` vs `nonEmpty`.** If a phase keys on a report file, an empty one
  almost certainly means "not run", not "run with no output". Use `nonEmpty`.
- **Every `checklist` and `set` quantifier is FALSE on an empty collection.**
  A framework with no stories yet must not read as "all stories complete". This
  is deliberate, and it is why `checklist: all` cannot be used to mean "nothing
  left to do" on a unit that has no task list.

### Artifacts of unknown cardinality

A framework that shards work into one file per story cannot name its artifacts
up front. Quantify over a glob instead — no BOS code changes:

```jsonc
{ "when": { "kind": "set", "glob": "stories/*.md", "quantifier": "all",
            "of": { "kind": "checklist", "file": { "rel": "" }, "quantifier": "all" } },
  "then": "done" }
```

### `constitutionRoot`

It says *which store* the constitution is read from: `own`, `system`, or
`user`. Spec-kit reads one constitution from the **system** store for every
store — including item-owned ones — so `constitutionRoot: "system"`. Getting
this wrong is not cosmetic: resolving per-store instead flips every item store
from `done` to `pending`.

### `artifactOrder` is separate from `artifacts`

`artifacts[]` describes what generates what. `artifactOrder[]` is display
order only. Names absent from it sort **after** everything in it,
alphabetically — spec-kit relies on that tail for `design.md` and
`test-results.md`.

## Packaging

Every descriptor must declare **`storeRoot`** — where this method keeps specs
inside a user's repository (`specs` for spec-kit, `openspec` for OpenSpec, `docs`
for BMAD), or `"."` if it writes at the repo root. `registerMethod` refuses a
descriptor without it, naming the pack.

It is required rather than defaulted because the field decides what BOS does to
someone else's source tree, and the default hid its own absence: with "absent ⇒
the repo root", a pack that MEANT the root and a pack that FORGOT looked
identical. Two shipped packs forgot, and the only symptom was silence —
`detectMethod` skips a pack with no `storeRoot`, so a repository already laid out
for that framework was never offered it, and registering with the pack anyway
dropped the spec store at the repo root. `"."` is what makes "I write beside the
code" sayable, so refusing absence costs nothing.

### Every path a pack declares stays inside its root

A pack that is only a `method/` folder ships no code, so it installs with no
consent — and its `method.json` is then the only thing standing between a
stranger's text and BOS's `fs` calls. So **every id and path in the descriptor
is confined**, by one rule in the one validator every descriptor passes
(`descriptorPathProblems`, `validate.ts`; run by `validateDescriptor` and by
`registerMethod` — the built-in pack and its flavors, every installed pack, every
fork and every workflow edit):

| What | Rule | Fields |
|---|---|---|
| An id BOS builds a path from | one segment, the item-id rule (`isSafeItemId`) | `id`, `phases[].id`, `phases[].skills[]`, `driverSkill`, `builders[]`, `agents[]`, `roles.*`, `modules[].id`, `workflows[].id`, `flavor.of` |
| A path | relative, no `..` segment, no NUL | pack: `templates`, `agentsDir`, `modules[].agentsDir`, `tools.dir`, `projectRuntime.from`, `phases[].instructions`, `project.files[].template`; repository: `projectRuntime.dir`/`marker`/`preserve[]`, `storeRoot`, `testFile`, `detect[]`; store: `sections[].rel` (may be `""`)/`leafMarker`/`alsoLeafMarkers[]`, `constitution`, `discrepancies.rel`, `artifacts[].id`, `project.manifest`/`dirs[]`/`files[].path`, every predicate's `file.rel` and `glob` |

A pack that fails is refused at install — and at registration, for a fork —
with a message naming the field (`projectRuntime.dir "../outside" must not
climb out with ".."…`). A new path-valued field in `types.ts` is added to
`descriptorPathProblems` or it is unchecked.

Text is not enough: a pack's `templates` can be a symbolic link to `/home`, and a
repository's `_bmad` a link to anywhere. So where a declared path is **used** it
goes through `declaredPath` (`pack-path.ts`) — the same text rule, then the
real-location jail (`jailResolveReal`) against the root it is declared against:
the pack's pack-relative paths at install (before anything registers), the
templates mount on every read, a phase's instructions in the pack and in the
overlay, and the project runtime's source, target and every file it copies.
`methodDir` names a directory after a method id (the overlay,
`data/method-releases/<id>`) and refuses an id that is not one segment.
`tests/specs/method-pack-declared-paths.test.ts`.

### A method id belongs to whoever registered it first

The registry records **who** registered each id (`methodOrigin`): BOS's built-in
pack (`builtin` — spec-kit and its flavors), one installed item (`item:<itemId>`),
or the user's own workflows (`user`). An id held by one source is **refused** to
every other, naming both — never overwritten. The same source registering again
is an upgrade or an edit, and allowed; the built-in pack may always take its
ids back (`ensureBuiltinMethod` repairs anything else holding them). The built-in
pack is registered before any installed pack or fork in every module instance
(`installMethodPack` and `ensureInstalledMethodPacks` call `ensureBuiltinMethod`
first), so `spec-kit` and `spec-kit-bos` are reserved: a pack declaring either is
refused at install, naming it, and so is a second item declaring an id another
item already registered.

`builtin` is set by the registry from that source and **never read from a
descriptor**: a pack's own `"builtin": true` is dropped, so it cannot label
itself "built in" or make itself impossible to uninstall.
`tests/specs/method-builtin-reserved.test.ts`.

**A method id and an item id are one namespace.** A method's Setup answers and
module selection live in `system/config/<methodId>/` — the folder
`itemConfigDir` gives the item of that id. So a pack's method id may be its
**own** item's id (bmad, openspec — the normal case), and the pairing with
anything else is refused both ways, naming both: `installMethodPack` refuses a
method id that is another installed item's id, and `assertItemIdIsNoOtherMethod`
(called by `installItemLink`, and by `installItem` before anything is written)
refuses an item id that a method from another source holds — another item's
pack, the built-in pack, a workflow of the user's.
`tests/specs/method-id-item-id-collision.test.ts`.

**Every method route registers before it looks.** A route handler has its own
module instance and an empty registry, so a route asking `getMethod(pack)` first
answered "No installed method" for an installed pack. Routes ask
`registeredMethod(id)` (`install.ts`), which runs `ensureMethodsRegistered` —
the built-in pack, the installed packs and the user's workflows — first: setup,
modules, map, people, topology, home-workflows, customize and releases.
`tests/specs/method-routes-fresh-instance.test.ts`.

A pack is an ordinary marketplace item (035: install copies nothing — one
symlink):

```
my-method/
├── method/
│   ├── method.json          # the descriptor: storeRoot, agentsDir, agentVisibility, …
│   ├── templates/           # mounted at /Methods/<id>/templates
│   └── agents/<id>/AGENT.md # the cast this framework's process assumes
└── marketplace.json         # item entry with a `method` facet
```

`agentVisibility: "delegate-only"` keeps a pack's internal cast out of the
agent picker while leaving it fully delegatable. Use it for agents a driver
delegates to rather than ones a user starts a conversation with.

**The built-in spec-kit pack ships no agents (089).** BOS's design roles —
`architect`, `architect-reviewer`, `ui-designer` — serve every method, so they
are BOS's own seeded agents (`seed/agents/`), each loading a method-neutral
skill (`bos-architecture`, `bos-architecture-review`, `bos-ui-design`). They
name no method's files: whoever delegates names the requirements files, the
design system and the output path; each writes its file there and replies with
a short receipt (`Wrote:`, `Verdict:`, open questions). The Devil's Advocate
and its `critic` role are retired: `grill-me` runs in the main conversation's
clarify step, where the user is. See
[sub-agents and delegation](assistant/sub-agents-and-delegation.md#bos-design-roles-089).

The registration below still matters for an installed pack's agents, and for
the built-in pack's should it ship any again. Its agents once went missing from
the picker, and the reason is worth knowing before adding a third registration
path: registering a pack is TWO steps (the method, and its
agent root), and for the built-in pack they lived in two functions.
`registerBuiltinPack()` did both but runs only from `instrumentation.ts`;
`ensureBuiltinMethod()` — the repair every route calls, because routes get
their own module instances under Next — did only the method. An instance that
never ran instrumentation resolved spec-kit perfectly and believed the pack
shipped no agents. Both now go through `registerBuiltinPackAgents()`, and
`listSubAgents`/`listDelegatableAgents` call the repair themselves, so no
caller has to remember.

An INSTALLED pack's agents are registered at boot and at install
(`registerInstalledMethodPacks`), and by any method resolution. Listing agents
deliberately does NOT re-run that discovery: `uninstallMethodPack` unregisters
a pack in memory while its item stays on disk, so a rediscovery pass triggered
by a read would bring an uninstalled pack's agents back.

Uninstalling an ITEM finds the pack to unregister by asking the registry which
pack is rooted at `<item>/method` (`registeredPackIdForItem`) — not by re-reading
the manifest. The manifest may have changed or become unreadable since the pack
registered, and the old fallback (guess "the pack id is the item id") left the
real pack registered after its item was gone
(`tests/specs/method-pack-uninstall-unreadable.test.ts`).

### Agents and skills are both read in place; a run gets a method by where it works (073)

A pack's **agents** and its **skills** are read from its own root in place. A
skill lives at `<packRoot>/skills/<skillId>/` and is read there by
`src/lib/agent/skills/method-skills.ts`, through the same reader as the library
(`readSkillAt`). Nothing links or copies a method's skills into the skill
library `data/skills/`: they are **not library skills**. They never appear in
Settings → Skills or in an agent's skill grid, and no agent lists them one by
one.

**How a run gets a method — `selectRunSkills`** (`src/lib/agent/skills/run-skills.ts`)
is the one selection, for every run kind. A method applies when:

1. the conversation's **work context** (`{ store, project? }` on the
   conversation, `src/lib/agent/work-context.ts`) is a store or Project it
   governs (`methodForStore(store, project, activeFeatureBranch)`);
2. the agent names it in `methods:` (Settings → Agents → Methods; 072's rule:
   it has what it names);
3. the agent is the pack's own (`packId`).

**Where the work context comes from:**

- **Build Studio's chat** sends its selection (store, and the Project it is in)
  with every run start (`client/work-context.ts` → `/api/assistant/runs` →
  `startAssistantRun`). It is validated once there and persisted on the
  conversation.
- **The agent** sets it with `workspace_select`.
- **Delegations** share their parent's conversation, and with it the work
  context.

**What a run that has a method gets:**

- **One prompt line per method** (the `methods` block): its label, why it
  applies, its skill count and its entry skill (`driverSkill`). It never gets one
  line per skill.
- **Its skills through the skill tools.** `skill_load`, `skill_read_file`,
  `skill_list` and `run_command skill=` resolve through `resolveRunSkill`: the
  run's methods first (a method is authoritative for its own pipeline), then the
  library. A method skill outside the run is refused, naming the method and how
  to reach it.

The canvas inspector (`readPhaseSkills`) and `methods_edit setSkills` resolve a
phase's skill the same way: the method's root first, then the library.

**Upgrading from an earlier BOS.** Before 073, an installed pack's skills were
symlinked into `data/skills/` and the built-in pack's were copied there with
provenance. `ensureSeed` now reconciles the library through
`removeMethodSkillsFromLibrary`:

- BOS's own links are removed;
- untouched copies are removed;
- a copy the **user edited** is kept as an ordinary library skill, and the log
  says so;
- queued keep-or-replace conflicts for removed skills are dropped.

#### The provenance hash covers the ASSET, not BOS's bookkeeping about it

`.installed-from.json` records a hash of the whole asset directory, and its only
value is that a mismatch means **the user** changed it. So every file BOS writes
into that directory for its own purposes must be excluded from the hash.

Those filenames are declared once, in **`src/os/asset-bookkeeping.ts`** — the
provenance file, the `.seed-rev` stamp, and each one-time migration marker. Add
a new marker THERE, never privately beside the code that writes it.

When the two disagreed, the result was a permanent false alarm:
`backfillLegacyAllowlists()` (deleted in 072) walked every directory under
`data/agents/` — marketplace-installed ones included — and dropped
`.capabilities-migrated` in each. The marker stays declared as bookkeeping, as
copies on disk still carry it.
The next reconciliation pass saw a changed directory and told the user their
agent had been "edited since it was installed". Accepting the update deleted the
marker, the next boot rewrote it, and the prompt came back forever.

Two rules follow, both guarded by `tests/services/bundled-assets.test.ts`:

- **A BOS-authored edit to an installed asset must re-stamp it**
  (`restampInstalledAsset`). Otherwise BOS's own write is indistinguishable from
  the user's, and the user is asked to arbitrate a change they never made.
- **"Keep mine" is not a no-op.** It writes `declined: { sourceHash, localHash }`
  into the provenance. Nothing else on disk distinguishes "the user kept theirs"
  from "nobody has been asked yet", so without it the identical question returns
  on the next pass. Both hashes are stored so the question is re-asked exactly
  when it becomes a new one — the item shipped different content, or the user
  edited theirs again.

Two consequences to keep in mind:

- Relocating a skill into a pack means its `data/` copy is ARCHIVED on the next
  boot (if BOS wrote it and nobody edited it) and then re-copied from the pack.
  On a deployment where that copy is unstamped or edited, it is left alone and
  the pack's version is reported as a **conflict** instead — nothing is
  clobbered, but the relocation does not complete by itself.
- The seeding step must run AFTER the archive and must not ride
  `reconcileInstalledItemAssets()`, which is memoized per data root and consumed
  by the agent store first. Riding it would archive the skill and never put it
  back, in the same process.

### Upstream releases: updating a pack's upstream from inside BOS (074)

A pack that vendors someone else's method (BMAD) can have its upstream content
UPDATED without anyone editing or re-publishing the pack. The pack's plugin
registers a **source** (`sdk.registerMethodSource({ check, stage })`,
`src/lib/specs/method/sources.ts`), and BOS does everything else
(`src/lib/specs/method/releases.ts`):

| | |
|---|---|
| store | `data/method-releases/<pack>/` — `active.json` `{ active, previous }`, `staged.json`, `.staging-<v>/`, `<v>/`; never inside the pack |
| fetch | `upstream-fetch.ts`: npm (`npmLatest`, `npmPackage`), GitHub (`githubLatestRelease`, `githubTag`, `githubReleaseAsset`) and `extract`; never executed; hosts from `BOS_NPM_REGISTRY` / `BOS_GITHUB_API` / `BOS_GITHUB_CODELOAD` / `BOS_GITHUB_DOWNLOAD`. **Verified beyond TLS:** an npm tarball must match the registry's `dist.integrity` (sha512 SRI) before it is unpacked — a version without one is refused; a tag is resolved to its **commit** (`/repos/<r>/commits/tags/<tag>`) and fetched by that commit; an asset's sha256 is recorded. Each fetch is an **origin** (`origins()`) |
| unpack | the one extractor, `tar-extract.ts` (`extractTgz`), for every fetch: it reads the tar itself and creates only directories and regular files inside the target (mode 0755 if executable, else 0644). Symbolic and hard links are **not created** and are listed on their origin (`skipped`) — a git repository may hold one; a device, a FIFO, an unknown entry type, or a name that is absolute or climbs with `..` (in the header, a pax `path` or a GNU long name) refuses the archive whole |
| stage | the source lays the release out in `.staging-<v>/` (`skills/`, `runtime/`, …); BOS validates — at least one skill, every phase's skill resolves in the release or the pack, and **nothing but files and directories** (a link the source made is a problem, naming it) — and reports skills added/removed, **skill files** and runtime files changed/added/removed by content hash against the active release (else the pack), a sha256 **digest** of each tree, and the **upstream** origins. `.bos-release.json` in the release keeps `{ version, upstream, digest }` |
| activate | the staged directory is renamed into place and `active.json` written atomically; the active and previous releases are kept, older ones pruned. A report with no `upstream` (staged before BOS verified releases) is refused: stage it again |
| rollback / discard | swap `active` and `previous`; drop the staged release |

A release replaces the pack's upstream CONTENT; the pack's adapter keeps coming
from the pack. A method's **content roots** (`methodContentRoots`) are its active
release, then its pack: its skills (073's in-place read) and its
`projectRuntime.from` resolve in that order, so the pack's own skills
(`bmad-driver`, `bmad-bos-*`) are never lost to a release. A fork reads its
source pack's releases (`methodReleasePack`).

Surfaces: Build Studio → Workflows → *method* → **Updates**
(`MethodReleasesPanel`), `/api/methods/releases` (GET status, POST
`check|stage|activate|rollback|discard` — reached only by the user's own page,
behind the same-origin guard), and the agent tool `methods_update`, which runs
`check` and `stage` only: `activate`, `rollback` and `discard` (`USER_RELEASE_OPS`)
change what the method's agents follow and run, so the tool refuses them, naming
the Updates panel — an agent stages and reports, the user decides
(`tests/specs/method-releases.test.ts`).
Changed runtime files are shown as the trust decision they are — agents run
them in the user's projects — and activation is the user's. Both the route and
the tool go through `releaseOp`/`releaseStatus`, which refuse a `pack` that no
method is registered under (**404** from the route) before any path is built —
`data/method-releases/<pack>` is named after a registered id only (security, S5;
`tests/specs/method-id-path-traversal.test.ts`).

### Agent roots can be directories OR providers

A `dir` root is `<id>/AGENT.md` files. A `provider` root is a pure function
returning agents in memory:

```ts
{ kind: "provider", packId, visibility, watch: string[],
  resolve(): Promise<{ agents: Agent[]; phases?: PhaseSpec[] }> }
```

`resolve()` **must emit no files** — generated `AGENT.md` files would be a
derived cache with no natural invalidation point, inside a user-owned tree
where neither the `.seed-rev` nor the provenance contract applies. It is
invoked at **discovery**, not at boot, and cached on `(packId, max mtime over
watch[])`. When that scan is ambiguous — an empty `watch`, an unreadable path —
it **re-resolves** rather than serving what it has: a stale entry means a
just-authored agent does not appear, which reads as the authoring tool being
broken.

**Most packs do not need a provider.** If your cast is checked in as
`AGENT.md` files, use a `dir` root: those are reviewable, diffable, and work
with no code running. Reach for a provider only when the agents genuinely
cannot exist as files — generated per install, or derived from a format you do
not control.

### Four levels of precedence

```
1. data/agents/<id>                          the deployment's own copy
2. data/method-packs/<packId>/agents/<id>    the user's OVERLAY
3. the installed pack root (dir or provider) what the pack ships
4. seed/agents/<id>                          what BOS ships
```

The overlay outranks the pack because it exists to shadow it; `data/agents/`
outranks the overlay because a hand-written BOS agent is a deliberate override.

### The overlay: BOS supplies the location, the pack owns the meaning

`data/method-packs/<packId>/` is a jailed, writable directory mounted at
`/Methods/<id>/overlay`. It exists because an installed pack root is read-only,
so customisation needs somewhere to go.

**BOS does not define what layering means inside it.** A framework that ships
its own customisation mechanism — BMAD's `customize.toml` has a base → team →
user structural merge — owns that; BOS provides the writable location and the
precedence, nothing more. Implementing a second merge on top would give a user
two competing systems and make "which version of this agent am I running" a
question with two answers.

Uninstalling removes the overlay's **mount**, not its **content**: a user's
customisations outliving an uninstall is deliberate, so reinstalling restores
them rather than silently discarding work.

### Modules

A pack may declare selectable sub-bundles:

```jsonc
"modules": [
  { "id": "bmm", "label": "BMad Method", "description": "…", "required": true, "default": true },
  { "id": "cis", "label": "Creative Intelligence Suite", "description": "…" }
]
```

- **What a module selects (075).** Mainly its **skills**: a content root's
  `upstream.json` `modules[<id>].skills` says which module brought which skill.
  `listMethodSkills` leaves out the skills of unselected modules; `core`, and
  skills no module claims (the pack's own), are always in. A module that
  declares an `agentsDir` also registers a root keyed `<packId>:<moduleId>`,
  with its own visibility. There is no default `agentsDir`.
- **One default rule:** `isDefaultModule` (`types.ts`, framework-free). A
  `required` module is always selected; a `default` one is selected until the
  user chooses otherwise. The install picker and the server use the same rule.
- **`implies` (083).** `{ "id": "archive", "implies": ["sync"] }`: selecting a
  module selects what it implies, transitively. `closeSelection` (`types.ts`) is
  the one rule: the writer stores the closure, and both pickers draw it, with an
  implied module checked, locked, and labelled "with <module>". OpenSpec's archive
  and bulk-archive imply sync, which they run inline. `validateDescriptor`
  reports an `implies` that names no module (`unknown-module`).
- **One writer:** `setModuleSelection(pack, ids)` (`modules.ts`). It stores the
  selection in `itemConfigDir` (`modules.json`, written atomically; a damaged
  file throws, naming it), re-registers the pack's agent roots
  (`registerModuleAgentRoots`, which unregisters first, so a deselection takes
  effect at once), and refreshes installed project runtimes. It is reached from
  the Marketplace's `ModulePicker` (checkbox cards, before the consent dialog),
  Build Studio → **Setup**, and `/api/methods/modules`.
- **The catalog.** A catalog entry's `method.modules` must equal the pack's — the
  picker renders from the catalog before anything is installed. The BMAD item's
  tests assert it.

### Setup: a method's install questions and its own config (075)

A pack's source may add `setup({ roots })` (the questions, read from its modules'
own definitions) and `renderConfig({ roots, projectRoot, runtimeDir, selected,
answers })` (the method's OWN config files). BOS owns the rest
(`src/lib/specs/method/setup.ts`):

- the form: Build Studio → Workflows → *method* → **Setup**, `MethodSetupPanel`;
- the answers: `itemConfigDir/setup.json`, `{ team, user }`;
- when rendering happens: right after `installProjectRuntime`, and on
  `refreshProjectRuntimes(pack, branch)`, which re-installs **only where the
  runtime is already present** after setup is saved or a release is activated.
  A home the store's gate refuses (no feature branch) is returned as
  `notRefreshed`, never written.

A question's `type` is `text`, `longtext` (a textarea, 083: a project context,
one rule per line), `single` or `multi`.

BMAD renders `_bmad/config.toml` / `config.user.toml` (`[core]`,
`[modules.<code>]`, `[agents.<code>]`, as BMAD's installer does), the legacy
`_bmad/bmm/config.yaml` and the merged `_bmad/_config/bmad-help.csv`. It creates
`_bmad/custom/` stubs once. The optional BrowserOS setup preset adds its design
and reviewer entries to the native workflow overrides, preserving existing
team and personal settings.

OpenSpec renders `openspec/config.yaml`, as `openspec init` writes it, and only while
it is still the untouched template the pack installs. OpenSpec never overwrites an
existing config, so Setup's answers are the defaults for a repository bound from
then on.

### A method's own tools (082)

A descriptor may declare `tools: { dir, env? }`: a directory relative to a content
root (the active release, then the pack) whose executables are the method's own
programs — OpenSpec's CLI, which every one of its skills drives.

- **Resolution:** `runMethodTools(who)` (`run-skills.ts`) finds them for every method
  applying to a run (073).
- **`run_command`:** mounts each directory read-only at its own path (docker), and runs
  the command with the directory **appended** to `PATH` — after the system's, so a
  pack's program named `git` or `python3` never replaces the real one — and `env`
  exported. Every value goes into the command line through the one quoting helper,
  `shellQuote` (`src/lib/system/shell-export.ts`): a directory or value holding
  `$(…)`, backticks, quotes or newlines stays literal. The mount is part of the
  sandbox's identity.
- **The env deny list:** `envRefusals` (same file) refuses the variables through
  which a value takes over *other* programs — the loader (`LD_*`, `DYLD_*`, …), the
  shell (`PATH`, `BASH_ENV`, `ENV`, `BASH_FUNC_*`, `PS4`, …), every interpreter
  (`PYTHON*`, `NODE_*`, `npm_config_*`, `PERL*`, `RUBY*`, `JAVA_TOOL_OPTIONS`, …),
  programs that run a named command (`GIT_*`, `SSH_*`, `EDITOR`, `PAGER`, …) and the
  network's trust (`*_PROXY`, `SSL_CERT_*`, `OPENSSL_*`). A deny list, not an
  allow-list, because a pack's env configures its own program, whose names BOS
  cannot predict (`OPENSPEC_TELEMETRY`, `OPEN_SPEC_INTERACTIVE`). A method declaring
  one — or whose tools directory holds a `:`, which `PATH` cannot — has its tools
  **withheld** whole: nothing mounted, put on `PATH` or exported, a warning logged,
  and the Methods block says why.
- **The Methods block:** names the tools as available, says they are not yet and
  that a release must be activated in Updates, or that they are withheld and why.
- **Confinement:** `tools.dir` may not leave its content root.
- **Consent:** a pack that declares `tools` is code. From a marketplace other than
  the user's own it installs, updates and registers only with the user's consent
  for that item — the one consent mechanism ([item plugins §9](plugins/item-plugins.md#9-consent-for-server-code));
  the dialog says it ships executable tools.

A release fetches a tool as a GitHub release asset:
`ctx.fetch.githubReleaseAsset(repo, tag, name)` downloads it, and
`ctx.fetch.extract(file)` unpacks it once the pack has verified it. OpenSpec checks the
platform tarball against the release's `SHA256SUMS` — which comes from the same
release, so it catches corruption, not a hostile release; what pins it is the asset's
sha256 in the review's **Fetched** list and in `.bos-release.json`. 074's review lists
the binary among the changed runtime files, so activating it is the user's trust
decision.

### Where a method's runtime lives, and when it is installed (079)

A pack that declares `projectRuntime` gets it installed where the work's code
lives — BMAD's `{project-root}`. `runtimeHome({ store, project? }, branch)`
(`project-runtime.ts`) is the one answer, by the store's kind (`store-kind.ts`):

| Kind | `{project-root}` |
|---|---|
| `user-specs` | `<store>/<project-id>/` — one runtime per BOS Project |
| `arbitrary` (a registered repository) | the repository's root, never the store's folder inside it |
| `item` | `items/<id>/`, beside the item's code |
| `marketplace` | each item's folder (its Projects are items) |
| `system` | none |

Paths are the branch's copy, from the repository (`repoRoot` off-branch, the
branch mount on one), never from climbing a symlinked store root.

- **Installed on bind.** `setMethodBinding` (`method/binding.ts`) is THE binding
  writer, behind `/api/specs` `set-method`. After the manifest write,
  `bindingChanged` installs into every home the binding governs. `createProjectIn`
  calls it for a new Project or item, and returns `runtimeNotInstalled` when it
  could not. Unbinding removes nothing: `_bmad/` holds committed overrides.
- **Behind the store's gate.** Every install (and every customisation, 078) passes
  `assertStoreWritable` (spec-fs): a writable store and a feature branch. It is the
  same gate and route every spec write uses (`branch-route.ts` `prepareStoreWrite`,
  through `storeWriteRootOn`), so the base checkout is never written.
- **Reachable by scripts.** `runProjectRoot(conversationId)` (`run-skills.ts`)
  resolves the work context's home on the conversation's branch. `run_command`
  mounts it at the same absolute path (`extraMounts`), `rw` only when the gate
  passes, otherwise `ro`. The mount is part of the sandbox's identity, so moving
  to another Project recreates it. The local backend runs on the host's paths, so
  there the read-only state is stated in the prompt, not enforced. The Methods
  prompt block states `{project-root} for this work is <path> (read-write | read-only …)`.
- **Per home everywhere.** Setup (`homes`), the inside view's Values, People and
  Customise all address `{ store, project? }`. `homesGovernedBy(pack, branch)`
  lists them.
- **`marker` (083).** By default a runtime is installed when its directory exists.
  Where that directory can exist without it — OpenSpec's `openspec/` exists from
  registration, holding the store manifest — `projectRuntime.marker` names the
  file whose presence means installed (`config.yaml`). Name the marker in
  `preserve` too, so it is written once and is the user's afterwards.
- **Registering is not binding with a branch.** `registerRepository` writes the
  store manifest and commits it, but installs no runtime: there is no feature
  branch. Setup lists the repository as not installed until it is installed there
  on one.

### A method's workflow per home (084)

A method source may add `descriptorFor({ roots, base, projectRoot, runtimeDir? })`:
the descriptor for ONE home, derived from that home's own files. `methodFor`
(`pipeline.ts`), the one resolution, applies it through `descriptorForHome`
(`method/home-descriptor.ts`) for every store or Project that has a runtime home
(079). A scope with none, such as `user-specs` itself, gets the pack's descriptor,
and the source is not asked. The result must keep `base.id` and pass
`validateDescriptor`. Otherwise resolving THAT store throws, naming the source and
the problems, and the per-store containment shows it on that store alone.

OpenSpec derives it from the schema the repository resolves:

- the schema is found as OpenSpec finds it — `config.yaml` `schema:`, then
  `openspec/schemas/<name>/`, then the release's and the pack's `schemas/`;
- an artifact the pack knows keeps the pack's phase;
- an artifact it does not know becomes a phase that is done when its `generates`
  exists;
- `apply` follows the schema's `apply` block.

The built-in schema derives exactly the pack's `method.json` phases, and the
item's tests pin that.

**Per unit (085).** `descriptorFor` may also receive `unit: { read(rel) }`.
`derivePhases`, the one unit evaluator, asks for each unit, reading through
spec-fs on the unit's branch. An OpenSpec change records its schema in
`.openspec.yaml`, and evaluates by it. A unit whose workflow cannot be resolved
is still listed, with no phases and `phasesError` saying why. Build Studio shows
that in place of the phase graph, and the store's other units are unaffected.

### Workflows that live in the project (085)

A method whose workflows belong to each project adds `homeWorkflows` to its
source: a `label` (OpenSpec's "Schemas"), `list`, and `fork`, `select` and `edit`
with `dryRun`. OpenSpec forks into `openspec/schemas/<name>/`, selects with
`config.yaml`'s `schema:`, and edits a fork's `schema.yaml`.
Fork the optional `bos-driven` schema before selecting it: the CLI resolves
the project copy, including its design and review templates. `spec-driven`
remains the default.

`home-workflows.ts` runs them through the same `contextFor` as Customise (078):

- every request, a dry run included, passes the store's gate on the branch;
- every file the method reports must be inside the home's runtime directory;
- it comes back before and after, so the user sees a preview.

An edit is 051's `WorkflowOp` (`isWorkflowOp` checks its shape). The method
refuses what it cannot express by throwing an Error named `HomeWorkflowRefused`.

The rest of BOS:

- **Route:** `/api/methods/home-workflows` (`GET` list, `POST` change).
- **Build Studio:** a tab named by `label`.
- **BOS's own fork** (051, `forkWorkflow`) refuses such a method, naming that tab.
  Its copy in `data/workflows/` is one the method's own tools never see.

### The Map: a method's workflows as the method describes them (076)

A pack's source may add `map({ roots, selected })`, returning a `MethodMap`
(`types.ts`, framework-free):

```ts
{ stages: [{ id, label, anytime? }],               // in order; an anytime stage is a row, not a step
  nodes:  [{ id, label, stage, module, description?, required?, menuCode?,
             outputs?, outputLocation?, persona?: { name, icon?, title?, skill } }],
  edges:  [{ from, to, kind: "before" | "next" }],  // solid "comes before", dashed "usually next"
  paths?: [{ id, label, description?, nodes: [ids] }],  // sizes of work
  problems?: [string] }
```

BOS draws it with no method-specific code: Build Studio → Workflows → *method* →
**Map** (`MethodMapPanel`), the first tab when the source has a map. Within a
stage, a workflow's column is its longest chain of "before" arrows
(`map-layout.ts`); a "next" arrow is a suggestion and moves nothing.
`getMethodMap` (`map.ts`) calls the source with the content roots (active
release, then pack) and the selected modules, and checks the answer at the
boundary: a shape BOS cannot draw is a `MethodMapError` naming the pack (502 from
`/api/methods/map`); a node in an undeclared stage, or an arrow or path naming an
unknown node, is left out and **named in `problems`**, which the Map shows.

A fork's Map, Setup and module selection are its base pack's
(`methodReleasePack`) — what its runs read. `getSetup`/`saveSetup`,
`setModuleSelection` and `moduleState` resolve the id once, in the lib.

BMAD's map is its own catalog: each module's `module-help.csv` (6.12 stages
`plan`/`2-planning` → Plan, `ship` → Ship, `anytime` → the Anytime row;
`preceded-by`, `followed-by`, `required`, menu code, outputs), personas from each
persona skill's `customize.toml` `[[agent.menu]]`, and the sizes of work from the
pack's `method/adapter.json` — BMAD states those only in prose.

### Inside a workflow, and the people (077)

Two more optional source members, both drawn with no method-specific code from the
Map (**Open workflow**, a double-click, or **People**):

- `topology({ roots, skill, projectRoot?, runtimeDir? })` → `MethodTopology`
  (`types.ts`) — or `null` for a workflow the method does not have:
  - `steps[]`: `{ id, label, file?, alternative?, gates[], decision?, sets?, spawns[] }`.
    `gates` are where it waits for the user. `sets` names the customisable sets
    placed on the step, even an empty one — where a reviewer can be added. Each
    spawn is `{ id, label, together, detail?, when?, disabled?, changedIn?, opens?,
    point?: { key, entry? } }`; `together` spawns are drawn in one bracket, and
    `opens` names a nested workflow.
  - `routes[]`: `{ from, to, label }`, listed under the steps.
  - `settings[]`: `{ key, kind, value, changedIn? }` — every other customisable key.
  - `stale[]`: what the method's description names but the release lacks.
- `people({ roots, projectRoot?, runtimeDir? })` → `{ people: MethodPerson[] }`, each
  with a `menu` of `{ code, description, skill? }`.

`src/lib/specs/method/inside.ts` decides **whose values**. A fork reads its base
pack's. A `store` must be one the method governs **with its runtime installed** —
a project's overrides live in that runtime directory, so the source gets
`projectRoot` and `runtimeDir`. Anything else is a `MethodProjectError` (400)
naming why, never the shipped values under the project's name. The answer is
checked at the boundary as the Map's is: a malformed shape is a 502 naming the
pack, and a route to an unknown step is dropped and named in `stale`.

BMAD derives the shape from its own data wherever it has some:

- steps from `step-NN-*.md` (an unnumbered `step-*` is an alternative), labelled by
  their headings;
- sets and settings from each skill's `customize.toml`, merged with
  `_bmad/custom/<skill>.toml` and `<skill>.user.toml` by a port of BMAD's
  `structural_merge`, which the item's tests prove against BMAD's own
  `resolve_customization.py`;
- people from the persona skills' `[agent]` tables.

What BMAD says only in prose — human gates, spawns no key names, triage routes,
which keys are sub-agent sets, the phases of a skill without step files — is in
`method/annotations/<skill>.json`. Every annotation is checked against the
active release.

### Customising a workflow (078)

`customize({ roots, skill, projectRoot, runtimeDir, scope: "project" | "user", edit,
dryRun })` → `{ file, before, after, notes?, topology }` is the pack's **one writer**
for its own override layer. `edit` is one of `set`/`reset` (a scalar),
`append`/`remove` (a plain list), `disable`/`enable` (a keyed entry), or `upsert`
(add or edit a keyed entry). Its shape is checked by `isCustomiseEdit` (`types.ts`).
An edit the method cannot express throws an Error named `CustomiseRefused`, carrying
the reason.

BOS owns the request and its gate (`customiseWorkflow`, `inside.ts`;
`POST /api/methods/customize`):

- a project is **required** — the override lives in its repository — with the
  method's runtime installed (077's rule);
- the edit is checked before the pack sees it;
- a refusal is a 409 with the method's reason;
- the file the pack reports writing must be inside the project's runtime;
- every change is a dry run first. The panel (`CustomisePane`) shows the file's diff
  and the pack's notes, and only **Save** writes — as BMAD's own `bmad-customize`
  shows a diff and waits for a yes.

BMAD's writer (`plugin/inside.js`) composes **sparse** layers only, as BMAD requires:

| Edit | What the layer gets |
|---|---|
| disable, enable | a keyed entry is replaced whole, so disabling restates it with `instruction = ""` |
| `append` | a plain list can only be added to; removing a shipped entry is refused, with why |
| `reset` | the key is removed from the layer; a layer left empty deletes its file |

It writes atomically under `<runtime>/custom/`, and says when the file it rewrites
had comments. Every edit kind is read back through BMAD's own
`resolve_customization.py` in the item's tests. The agent's path is unchanged:
BMAD's `bmad-customize` writes the same files.

### Agent precedence

`data/agents/` → pack roots (sorted by **pack id**) → `seed/agents/`. A local
copy always wins. Two packs offering the same agent id is **reported**, never
resolved silently — that ordering exists so a conflict is visible, not so it
can be quietly broken.

### Origin gate

A pack carrying a `plugin/` facet is server-side code. From one of your own
marketplaces (`user-marketplaces/<id>`) it installs freely; from any other marketplace it requires an
explicit opt-in **recorded per item**. Not a global setting (which would cover
every future pack) and not a dismissible warning (which is not a decision).
Since 057 this is the one consent policy for every item's server code — plugins
and services as well as packs (`src/system/items/origin-opt-in.ts`): the install
asks through the Marketplace's consent dialog before anything is linked or
loaded, and `installMethodPack`, the plugin loader and the service manager all
check the same record. See
[Item plugins § Consent](plugins/item-plugins.md#9-consent-for-server-code).

## Changing a workflow (051)

There are **two** ways to change how a pipeline behaves, and picking the wrong
one is expensive in a way that shows up months later.

A fork's id is a workflow id (lowercase letters, digits, dashes) and is the only
thing `data/workflows/<id>` is built from (`workflowDir`, `user-workflows.ts`,
which refuses anything else). An id that is not one names no workflow of the
user's — `readUserWorkflow` answers none without touching disk — so
`DELETE /api/workflows?id=../vfs/x` and a PATCH with such an id are refused,
and `deleteUserWorkflow` (the one delete, behind the route) removes only a
workflow the user owns, then unregisters it. Both the fork file and a phase's
instructions are written with `writeFileAtomic`.

| | overlay (`data/method-packs/<id>/`) | fork (`data/workflows/<id>/`) |
|---|---|---|
| what it changes | one **file** of the pack — a prompt, a template, an agent | the workflow's **structure** — which phases exist, their order, their gates |
| scope | that pack, **everywhere** it is used | a **new named** workflow, bound per store or Project |
| upstream | keeps receiving the pack's improvements, file by file | receives nothing; it is a snapshot |
| needs a fork | no | yes, by definition |

**Reach for the overlay first.** "Our `review` prompt should say this" is an
overlay edit: it survives upgrade, uninstall and reinstall, and every *other*
file in the pack keeps improving. Forking to change one prompt trades a pack you
never have to maintain for one you now do.

**Fork when you want a variant**: "BMAD without the PRD step, for these two
repos, while everything else stays on stock BMAD." That is a different workflow,
not a different opinion about one file.

### Editing a fork

One function, `applyWorkflowEdit`, behind both the Build Studio canvas and the
agent's `methods_edit` tool. The op set is closed: `addPhase`, `removePhase`,
`renamePhase`, `movePhase`, `setRequires`, `setOptional`, `setArtifacts`.

Every edit carries the `rev` it was made against and a mismatch is **refused**,
naming both revisions — otherwise "the user and the agent both edited" resolves
by whoever wrote last, silently.

Every edit is validated before anything is written: dangling references,
duplicate ids, an empty phase list, and dependency cycles over gates *and*
`dependsOn`. A refusal is a normal outcome carrying its reason; a pack's
workflow refuses every structural op and says to fork.

An op that does more than it was told **says so**. Removing a phase drops the
gates pointing at it and orphans the artifacts it produced, and both come back
as warnings. Removing a phase some rule `dependsOn` is refused instead, naming
who depends on it — dropping a clause changes what the surrounding condition
means, and that is not BOS's call.

### Adding a gate is the one warned operation

`phases[].requires` is the only **enforced** edge kind: unsatisfied, the phase
reports `Blocked`. Adding one can flip live features en masse — the measured
case in `PhaseSpec.requires` is 120 of 132 — so before it applies, BOS evaluates
every bound unit twice and reports which would be blocked and **out of how
many**.

The denominator matters. "0 would be blocked" and "nothing is bound to this
workflow, so nothing was checked" are the same number and opposite facts, so an
unbound fork says it was not checked rather than implying safety.

### Upgrading a fork: re-fork and re-apply

A fork records its **baseline** — the source exactly as taken — so
`diff(baseline, yours)` is precisely your own edits, separable from what the
base already said. That delta is *derived*, which is why 051 needs no patch
format, no path selectors and no merge rules.

When the source pack moves on, the canvas says so and `methods_fork_status`
lists what you changed. The upgrade itself is:

> "Upgrade `my-bmad` to the new version of BMAD."

An **agent** does it: fork the pack's current version under a new id, then
re-apply your changes with judgement. That last word is the reason it is not a
merge engine — if the base renamed a phase you had changed, whether your change
still means the same thing is a question worth answering out loud. A merge
engine answers it silently and mechanically.

### There is no "override"

An earlier design had a third mechanism: a pack declaring a customisable
*surface*, patched in place. It was dropped, and the reason is worth keeping.
No pack filled the `overrides` field BOS defined, so the feature was inert on
everything shipped; and the overlay already handles content edits at file
granularity while keeping upstream improvements.

BMAD *does* ship an override surface, in its own format — a `customize.toml` per
skill, resolved `_bmad/custom/<skill>.user.toml` > `_bmad/custom/<skill>.toml` >
the shipped defaults. That is a reason NOT to build a second one: a pack with its
own merge, layered under BOS's, makes "which version of this am I running" a
question with two answers. BOS supplies the writable location and the precedence
between files; what layering means inside a pack's own config is the pack's. What was left was
structural override, which only pays for itself if re-applying onto a moved base
can be done mechanically, and it cannot.

## Assigning a method

`project.json` → `spec-store.json` → your global default (Settings → Build
Studio) → `spec-kit`. At each level `workflow` supersedes `method`, so a store
bound to a fork writes `"workflow": "my-bmad"`. The default is **per user**:
`data/` is a per-user volume under Bastion.

`bos-system-specs` binds nowhere (`StoreKind` "system"): it is spec-kit — its BOS
flavor — whatever its manifest, a project or the global default says (090 D7), and
read-only.

**A method's flavors (090).** Every method serves two purposes: things that run in
BOS (BOS's specs, apps), and software built in BOS and used elsewhere. The second is
the method as upstream ships it — the *vanilla* descriptor; the first is its *BOS
flavor*, a descriptor of its own beside it, declaring
`flavor: { of: "<method>", defaultFor: [<store kinds>] }`. A pack ships a flavor in
`flavors/<id>/` (its own `method.json`, templates and skills: a method's skills are
read from its content roots, so a flavor on the pack's root would offer both sets);
`readPackFlavors` (`builtin-pack.ts`) registers each with its own root.

- **Which one a binding means.** `resolveMethod(binding, storeId, kind)`: a binding
  that names a method by its **bare id** resolves to that method's flavor whose
  `defaultFor` holds the home's kind — spec-kit's BOS flavor in `user-specs`, the
  system store and apps; vanilla in a registered repository. A workflow named in
  full (`spec-kit:spec-kit`) or a flavor's own id (`spec-kit-bos`) is taken as
  written: that is how a project chooses the other.
- **One place for it.** `resolveBinding(name, kind)` (`resolve.ts`) answers the same
  for a home that does not exist yet (registering a repository, creating an app)
  and says what to record — a bare id stays bare so the home keeps resolving by
  where it is. `setMethodBinding` checks what the binding means there;
  `assertDefaultable` accepts a method whose flavors cover the kinds it does not.
- **Never ambiguous.** Registration refuses two flavors of one method claiming the
  same kind (`assertOneFlavorPerKind`, `registry.ts`): which one the bare id meant
  would otherwise be registration order. A fork does not inherit its source's
  `flavor`. A flavor is never *detected* in a repository — it is chosen by where
  the work lands, not by a folder's name.
- Named workflows (049) cannot be flavors: they share one descriptor.

**The built-in spec-kit pack (090, 091).** `seed/method-packs/spec-kit/` is upstream
spec-kit v1.4.5 at its root and its BOS flavor, `spec-kit-bos` ("spec-kit · BOS"), in
`flavors/bos/`:

```
method.json              id "spec-kit" — vanilla: upstream's nine commands; storeRoot ".", section "specs"
skills/speckit-*/        upstream's commands and bundled extensions, rendered as skills
skills/speckit-bos/      the adapter: the agent's map (skills, files, scripts, hooks, plain-word next steps)
runtime/                 `.specify/` as `specify init --integration claude` writes it, minus integration files
extensions/<id>/         git, github, bug, assess, agent-context — offered as modules
upstream.json, LICENSE   version and module → skills; spec-kit's MIT licence
flavors/bos/             id "spec-kit-bos" (091):
  method.json              upstream's nine phases + ui-design, design, review, test
  skills/speckit-<cmd>/    upstream's commands, rendered with the `bos` script variant
  skills/speckit-bos-*/    BOS's extension's commands, rendered
  skills/speckit-bos-flavor/  the adapter (driverSkill): targets, homes, speckit_script, stop rules
  presets/bos/             BOS's preset: the spec template with App Target and Owns
  extensions/bos/          BOS's extension: ui-design, design, review, test, and their hooks
  specify/                 the flavor's `.specify/` overlay: the preset's templates, extensions.yml
```

**spec-kit · BOS (091)** is spec-kit customised only through spec-kit's own
mechanisms, so it follows upstream's releases:

- **Upstream's commands, rendered for BOS's homes.** `renderCommandSkill(…, { script:
  "bos" })` makes two changes to vanilla's skill: `{SCRIPT}` becomes the
  `speckit_script` tool, and `.specify/` becomes the flavor's mount
  (`/Methods/spec-kit-bos/templates/`), the constitution BOS's
  (`/Specs/bos-system-specs/.specify/memory/constitution.md`). A test undoes exactly
  those two and compares with vanilla's (`speckit-flavor-render.test.ts`).
  `stageSpeckit` writes these skills into every release's `flavors/bos/`, and the
  flavor is registered with spec-kit as its release pack — so its content roots are
  `<active release>/flavors/bos`, then the pack's (`methodContentRoots`: a method sits
  in a release where it sits in its pack).
- **BOS's preset and extension** are BOS-owned sources; `buildBosFlavorParts`
  (`speckit/stage.ts`, run by `tools/speckit/vendor.ts`) renders the extension's
  commands as `speckit-bos-*` skills and lays out `specify/` as `specify preset add` and
  `specify extension add` would. A test keeps the committed copy equal to the build.
  The extension's commands delegate to the design roles (089) with their inputs and
  output: UI Designer → `mockup.html`, Architect → `design.md` (then its review),
  Architect Reviewer → `review.md`, `buildstudio_run_tests` → `test-results.md`
  (with a `**Status**:` line). Hooks: `after_specify` ui-design, `before_plan` design,
  `after_implement` test — all optional, offered in words.
- **The templates mount is layered** (`methodTemplateRoots`, `ReadonlyFS` over a
  function of layers, resolved per read): a flavor's `templates` in each content root,
  then its method's project runtime (`projectRuntime.from`) in each — so
  `/Methods/spec-kit-bos/templates` reads as upstream's `.specify/` with BOS's preset
  installed, and a release activated or rolled back is seen with no remount (the same
  fix reaches vanilla's `/Methods/spec-kit/templates`).
- **`speckit_script`** (`tools/server/speckit.ts` → `speckit/bos-scripts.ts`) answers
  `check-prerequisites`, `setup-plan`, `setup-tasks` and `resolve-template` as
  upstream's bash scripts do — same keys, same refusals — for a `feature` named
  store-prefixed (`user-specs/<project>/<NNN-slug>`, `item-<id>`), with paths the
  agent's tools read. It replaces `.specify/feature.json`, which upstream's specify
  writes and the read-only mount cannot hold; `setup-plan`'s copy goes through
  spec-fs's write gate. Its oracle is upstream's scripts themselves
  (`speckit-bos-scripts.test.ts`). v1.4.5's specify names the feature directory
  itself (`create-new-feature` is no longer called), so the adapter supplies
  `SPECIFY_FEATURE_DIRECTORY`: a numbered folder in a `user-specs` Project.
- **The descriptor**: each phase names its skill; `design` is optional and its
  `review` owed only once `design.md` exists; `test` is owed once every task is done
  and completed by `**Status**: PASSED`; `converge` is upstream's (it appends tasks)
  and reads no `discrepancies.md`. BOS's steps' artifacts declare what they are made
  from (`requires`), which is what places them beside `plan`/`tasks` in the phase
  graph.
- **An agent's `methods:` is taken as written.** A bare `spec-kit` there is vanilla —
  an agent has no home whose kind could pick the flavor — so an agent that works on
  BOS's specs names `spec-kit-bos`.

- **Updates.** BOS core registers spec-kit's source (`speckit/source.ts`) with the
  pack (`registerBuiltinPackParts`, the one registration the boot step and
  `ensureBuiltinMethod` share). spec-kit has no release assets: a release is its
  git tag. `stageSpeckit` (`speckit/stage.ts`, plain Node) lays it out;
  `tools/speckit/vendor.ts` writes the pack's own copy with the same function.
- **Rendering.** Upstream ships command templates, not skills; its Python CLI
  renders them. `speckit/render.ts` ports the Claude integration's transform
  (frontmatter, `{SCRIPT}`, `.specify/` paths, `/speckit-<cmd>` references, hook
  note, argument hints) and the extension path. Its oracle is upstream's own output
  at the tag, checked in under `tests/fixtures/speckit-1.4.5/` — every core and
  extension skill, and the runtime, byte for byte. The runtime's command names
  follow the skills' (`/speckit-plan`), as upstream's init does for that
  integration.
- **Modules** are upstream's bundled extensions. `renderConfig` does what
  `specify extension add` does for the selected ones: the folder into
  `.specify/extensions/<id>/`, its hooks merged into `.specify/extensions.yml`
  (BOS's own entries only; the user's are left alone). The git module duplicates
  BOS's own `prj/*` branching and is off by default.
- **The repository layout** is upstream's: the store is the repository root,
  `specs/NNN-…/` its section, `.specify/` beside it — so the constitution
  (`.specify/memory/constitution.md`, `constitutionRoot: "own"`) is the
  repository's own (D2). The runtime preserves what upstream treats as the
  project's: `memory`, `templates/overrides`, `presets`, `extensions.yml`,
  `feature.json`.
- **A repository registered before 090** kept its store at `<repo>/specs/` with
  units in Project folders — BOS's layout. `tools/migrate/090-speckit-repositories.mjs`
  (run by the Supervisor at startup; BOS's boot refuses unmigrated ones, naming
  it) binds such a repository to `spec-kit-bos`, its exact earlier behaviour, in
  one commit of its manifest. To move it to vanilla, re-add it.

**Where a method can be bound (083).** A descriptor may declare
`storeKinds` — the kinds of store (`store-kind.ts`) it can run in. OpenSpec
declares `["arbitrary", "item"]` — registered repositories and marketplace apps
(087), never `user-specs`: its CLI finds its root by the nearest `openspec/`. `canBindTo` (`types.ts`) is the rule, and
`assertBindableTo` (`binding.ts`) the one gate. `setMethodBinding` and
`createItemSpec` (before anything is written) refuse other kinds, naming where the
method can be bound. `MethodPicker` offers a method only where it can be bound.
Such a method also cannot be the global default (`assertDefaultable`, on the
Build Studio settings save): the default reaches every store that binds nothing,
by inheritance. `validateDescriptor` reports an unknown kind (`unknown-store-kind`).

**A registered repository is not rebound in place to a method that keeps its specs
elsewhere (085).** `registerRepository` puts the store where the chosen method
keeps its specs (`storeRoot`). Rebinding to a method with another `storeRoot` would
leave everything that method writes outside the store, undiscovered. So
`setMethodBinding` refuses, naming both folders. The user removes the repository
(Forget keeps its files) and adds it again with the method chosen.

**An item's spec folder (087).** An item keeps its specs in the folder that holds
its `spec-store.json`, else `spec/`. `itemSpecFolder` (`src/system/items/spec-folder.ts`)
is the one rule, for:

- the item scanner (`listItemStores`);
- the facet rule;
- the branch resolution (`branchItemStoreRoot`);
- item creation;
- the catalog scan and spec adoption.

No method is consulted: the data says where the specs are, as a repository's
manifest does. A method names the folder its new items get with
`itemStoreRoot` (default `spec`). `validateDescriptor` refuses anything but one
plain folder name that is not a facet's (`invalid-item-store-root`). OpenSpec's
is `openspec`: an app's specs are then in `items/<id>/openspec/`, which is also
its runtime home's `openspec/` (079), where OpenSpec's CLI looks.

**An item is one spec, a project of features, or a store of units (087, 092).**
The method says how a NEW item is laid out; the data says how an existing one is
read (`itemShape`, `pipeline.ts`), as 087 split the folder (`itemStoreRoot` for a
new item, the manifest for an existing one):

| The method | The spec folder | Shape | Units |
|---|---|---|---|
| no root section (OpenSpec) | any | `sections` | in its named sections, as in a registered repository |
| a root section | holds the leaf marker directly | `one` | the folder itself, `item-<id>` (`buildItemSpecification`; its row lists the folder's files) |
| a root section | does not | `features` | the feature leaves inside it, `item-<id>/<NNN-slug>`, as a Project's |

- **`itemUnits`** (`"one" | "features"`, default `one`) is what a new item holds;
  `features` needs a root section (`invalid-item-units`). spec-kit · BOS declares
  `itemUnits: "features"` and `itemStoreRoot: "specs"` — upstream's project layout,
  `items/<id>/specs/NNN-feature/`. BMAD, and a fork made before 092, keep `one`.
- **Read on the item's branch.** An app of features is listed and drawn as a
  Project: `walkFeatureLeaves` from its folders, its row holding its feature folders
  and any loose file. One with no feature yet lists no unit, as an empty Project.

- **Creating one of features (092):** a new app gets its first feature,
  `<folder>/001-<id>/<leaf marker>` (the body, or its name as title); an adopted
  one-spec folder becomes that feature, an adopted project is copied as it is. An
  EXISTING app's id makes its next feature, numbered past every numbered folder (as
  `gitlab_start_feature` numbers a Project's) and written through spec-fs's gate;
  an app that is one spec still refuses. The manifest in a non-default folder marks
  the folder and binds only a method that was named: an app created with no method
  follows the user's default.
- **Creating one in sections:** `createItemSpec` writes no root artifact under such a
  method. The new item gets its folder with its binding, and the method's runtime
  on create. A spec body is refused, saying why; a whole folder (spec adoption,
  which carries the source's method) is copied in. With neither body nor files, a
  one-spec item's spec is titled with its name (Build Studio's "New app" no longer
  writes one). `app_spec_create` takes no body for such a method.
- **Rebinding one:** an item is not rebound in place to a method whose item folder
  differs from where its specs are; `setMethodBinding` refuses, naming both folders.
- **Offering methods:** the "New app" dialog lists only methods bindable to an item
  (`canBindTo`), from `/api/workflows` rows carrying `storeKinds`.

**A marketplace item binds at birth, in `createItemSpec` — not in its callers.**
An item store has no manifest of its own, so its binding lives in the item's own
spec folder's `spec-store.json` and travels with the item when it is published;
`item-stores.ts` reads `workflow` **and** `method` from there, the same pair the
chain above resolves. Both halves used to be one-sided: `setItemWorkflow` wrote
`workflow` while the reader looked only at `method`, and only Build Studio's
dialog bound at all — `app_spec_create`, which is how the agent creates an app,
had no way to name a method. An app requested "using the BMAD method" therefore
came out reporting spec-kit, with its first artifact written under spec-kit's
leaf marker. Pass `workflow` to `app_spec_create` whenever the user names a
method; an unknown one is refused rather than defaulted.

Binding an item is **branch-scoped end to end**. `setItemWorkflow` merges rather
than reconstructs, so it reads the manifest before writing it — through the SAME
branch, because under the Supervisor a new item exists only in that branch's data
clone and an unbranched read cannot even find the store (it threw `Unknown spec
store "item-<id>"`, one step after the first artifact was written, leaving the app
created and unbound). `methodFor` takes the branch for the same reason: the
binding is read off the STORE RECORD, and a branch-only item has no base record to
read it from.

**Adopt a new method on a NEW store or Project.** Converting an existing one
changes what counts as a unit, and a framework with a different leaf marker
discovers none of the existing content. Preflight will tell you exactly which
paths would stop being visible — including work that exists only on a draft
`bos/*` branch — and refuses rather than warning. The same check runs on a pack
*upgrade* that changes the effective descriptor, which is the more dangerous
case because nobody chose it.

Content is never deleted by a method change. It stops being *discovered*, which
looks identical from the sidebar and is why preflight lists paths rather than a
count.

## Uninstalling

Removes the descriptor, the agent root and the template mount. The built-in
pack's uninstall is refused — decided by `methodOrigin(id) === "builtin"`, the
registry's record of who registered it, never by the descriptor's `builtin`. A store still
bound to the pack renders **"method not installed"** and never silently falls
back to spec-kit — reinterpreting OpenSpec content through spec-kit's rules
produces output that is confident and wrong.
