# OpenSpec pack redesign — the same process as BMAD (072–080)

**Status:** decisions recorded (§11, Alex 2026-11-22); slices in §12.
**Inputs:**

- An analysis of upstream OpenSpec, `Fission-AI/openspec`. Latest is **v2.1.1** (2026-11-19, `0c737dc`), and `main`
  equals the tag. The sources are in `/tmp/openspec-research/` (clone, npm 2.1.1 tarball); nothing was executed.
- A map of the current pack, `bos-marketplace/items/openspec`.
- The BMAD redesign it mirrors: `docs/plans/2026-11-21-bmad-pack-redesign.md`, and specs 072–080.

## 1. What OpenSpec is (2.1.1, verified)

- **One workflow model, stable since 1.13.0.** There is a single schema, `schemas/spec-driven/schema.yaml`:

  | Artifact | Generates | Requires | Notes |
  |---|---|---|---|
  | proposal | `proposal.md` | — | |
  | specs | `specs/**/*.md` | proposal | delta specs |
  | design | `design.md` | proposal | conditional — "create only if…" |
  | tasks | `tasks.md` | specs, design | |
  | apply | — | tasks | tracks `tasks.md` |

  Status is file existence only: `done` / `ready` / `blocked` / `skipped`. A skipped conditional artifact satisfies its
  dependents. `skip_specs` in `.openspec.yaml` marks specs as skipped.
- **The CLI drives everything.** The 12 agent skills (`openspec-propose`, `-explore`, `-apply-change`,
  `-update-change`, `-sync-specs`, `-archive-change`, plus optional `new`, `continue`, `ff`, `verify`,
  `bulk-archive`, `onboard`):
  - call `openspec list|status|instructions --json` for every step;
  - write to `resolvedOutputPath`;
  - tick tasks at `sourcePath:line`.

  Without the `openspec` CLI on PATH and an `openspec/` root, they stop.
- **Skills, not commands (2.0).** One shared copy lives in `.agents/skills/`, linked into each tool's folder. 2.1
  installs them **globally** by default; `--scope project` keeps them in the repo. They are generated from templates in
  the package, and the repository's `skills/` folder is a generated mirror of them.
- **Its own customisation:**
  - `openspec/config.yaml` has `schema`, `context` (≤50 KB, injected into every artifact, apply and archive),
    `rules{artifact:[…]}` (only for that artifact) and `operations.apply|archive.guidance`.
  - **Schemas** override whole directories — project `openspec/schemas/<name>/`, then user, then package — via
    `openspec schema fork|init`.
  - `openspec update` replaces built-in skill folders wholesale, so edited skills are lost.
- **Optional units = a profile, not modules.**
  - `core` gives 6 workflows.
  - `custom` lets the user pick any of the 12 (sync is added when archive is chosen).
- **No sub-agents.** Every skill is single-agent. The human gates are:
  - propose/ff stop after planning;
  - explore asks yes/no before writing;
  - update confirms each revision;
  - apply pauses on ambiguity;
  - verify reports only;
  - archive asks "sync now / archive without syncing / cancel".
- **Archive: two semantics.**
  - The CLI `openspec archive` merges strictly: RENAMED → REMOVED → MODIFIED → ADDED, takes a lock, and rolls back.
    It needs `--yes` with no TTY.
  - The skills sync **leniently** by hand, then `mv`.
- **Runtime.** The CLI needs Node ≥22.20, or a standalone binary — a per-platform release asset, with `SHA256SUMS`.
  It sends telemetry to `edge.openspec.dev` (off with `OPENSPEC_TELEMETRY=0`), runs an npm update check
  (`OPENSPEC_NO_UPDATE_CHECK=1`), and prompts (`OPEN_SPEC_INTERACTIVE=0`).

## 2. The pack today (`items/openspec`, one commit, 2026-09-16)

It is data only: a hand-transcribed `method.json` (pinned to 1.13.0 as `version` *and* upstream), an
`openspec-driver` skill, four templates, a `spec/` folder and usage docs. It has no plugin, so none of 074–080
applies.

| | BMAD (2.7.0) | OpenSpec today |
|---|---|---|
| Updates from upstream (074) | `check`/`stage` | none; the Updates tab says "does not update" |
| Setup (075) | module questions → `_bmad/config.toml` | none; Setup shows a broken **Install** button (409) |
| Map (076) | catalog → stages, personas, paths | none; tab hidden |
| Inside / People (077) | step files + annotations | none |
| Customise (078) | `_bmad/custom/*.toml` | none |
| Runtime per Project (079) | `_bmad/` installed on bind, mounted for scripts | none; the CLI is not available to runs |
| The method's own skills | upstream skills | BOS's own driver; never calls the CLI; tells the **user** to run `openspec archive` |

### Defects found (verified)

- **D1 — `tasks` shows Blocked when `design` is skipped.**
  - `tasks` requires `design`, and `design` is neither optional nor `else`.
  - The driver says skipping design does not block tasks, and upstream treats a skipped conditional artifact as
    satisfied.
  - `skip_specs` is read by nothing.
- **D2 — the archive is "read-only" only through some doors.**
  - `assertEditablePath` guards `app_spec_write`, the `/api/specs` write/delete/rename routes and lifecycle.
  - It does not guard `app_spec_edit`, `app_spec_patch`, the VFS `file_*` tools or sub-agents in worktrees.
  - The usage doc and driver promise refusal "from the assistant alike".
- **D3 — the archive guard resolves the method per store, not per Project** (`methodForOrNull(storeId)`), so an
  OpenSpec-bound Project in another store is unguarded. `nextFeatureId` has the same flaw.
- **D4 — repository detection is unwired and mis-ordered.**
  - `detectMethod` is called by nothing in the UI, yet the docs promise a preselection (050 FR-004).
  - It returns the first method, alphabetically, whose `storeRoot` exists, so **any repo with `docs/` is detected as
    BMAD** before `openspec/` is looked at.
  - The test registers a renamed spec-kit as "openspec", so it cannot see either problem.
- **D5 — rebinding a registered repository may not take effect** (inferred): registration writes `workflow`;
  `setMethodBinding` merges `method`; resolution reads `workflow ?? method`.
- **D6 — Setup assumes a runtime.** A method without one gets an Install button that answers 409, and copy that says
  binding installs it.
- **D7 — drift.**
  - The fixture in `openspec-pack.test.ts` no longer matches the shipped descriptor.
  - The tests that read the shipped one `test.skip` when the marketplace is absent.
  - The catalog tags say `bmad, agile`.
  - The `method-packs.md` example descriptor is stale (1.0.0, `project.md`, `rel: archive`).
  - The pack's spec, design and tasks are unticked and partly contradict `method.json`.
- **Inferred: a CLI-created change is invisible until it has a proposal.** `openspec new change` writes
  `.openspec.yaml` first, and the leaf marker is `proposal.md`.

## 3. Constraints carried over from BMAD (072–080)

- **The current release, nothing unreleased** (BMAD Q4). The router skill (PR #2287) is not merged and is out of
  scope.
- **The method's own mechanisms for customisation** (BMAD Q3). For OpenSpec these are `config.yaml` and schema forks,
  not BOS overlays.
- **The user chooses units, not skills** (BMAD Q5) — here, OpenSpec's workflows.
- **No method-specific code in BOS core.** Everything OpenSpec-specific lives in the item's plugin; BOS gains only
  generic capabilities.
- **Updates from inside BOS; the pack itself is never modified** (074). Fetched content is data; code runs only in
  `run_command`'s sandbox, after the user trusts a release.

## 4. Design A — releases (074, reused)

`plugin/upstream.js`:

- **`check`:** npm `@fission-ai/openspec` latest.
- **`stage(version)`** lays out a release from the GitHub tag and its release assets — data only, nothing executed:
  - `skills/openspec-*/` — the generated mirror at the tag, all 12;
  - `schemas/spec-driven/` — `schema.yaml` and its templates;
  - `runtime/bin/openspec` — the standalone binary for the host platform, verified against `SHA256SUMS`;
  - `upstream.json` — version, and which workflow each skill implements.

  The review dialog (074) lists the changed skills and the changed **binary** (its checksum), because activating
  means trusting code that BOS will run.
- **The descriptor is generated from `schema.yaml` at stage time.** Phases, artifacts and requires come from the
  schema, with BOS's additions (the `context` phase, the `ui` mockup) appended by the pack's adapter. A new schema
  version then needs no hand-transcription — and D1 is fixed at the source: a conditional artifact is `optional`.
  *This needs one generic BOS capability: a release may supply a descriptor overlay. See §8.*

## 5. Design B — workflows and setup (075, reused)

- **Workflows as modules.** The pack declares OpenSpec's workflows as modules:
  - `core` (required): propose, explore, apply, update, sync, archive;
  - optional: new, continue, ff, verify, bulk-archive, onboard.

  The install dialog's checkboxes (ModulePicker) select them, and a method's skills are filtered to the selected ones
  (`upstream.json`'s map), exactly as BMAD's modules filter its skills.
- **Setup questions.** OpenSpec has no install questions, so Setup asks for what `config.yaml` holds:
  - **project context** (a text area);
  - **per-artifact rules** (proposal, specs, design, tasks).

  These are *per project*, because `config.yaml` is committed in the project. Setup's answers are a default that
  `renderConfig` writes into a home's `openspec/config.yaml` **only when it has none**; after that the file is the
  user's, edited in place.
- **The runtime (079, reused).**
  - `projectRuntime` here is OpenSpec's own root, `openspec/`, with `config.yaml` (from the template or Setup) and
    `.openspec.yaml`-aware changes. It is installed on bind like BMAD's `_bmad/`, and never over the user's files.
  - The binary is **not** copied into the user's repository. It needs a new generic capability (§8): a method's
    release ships **tools** that `run_command` puts on PATH for runs that method governs, read-only, from the active
    release.
  - Runs are headless, so BOS sets `OPENSPEC_TELEMETRY=0`, `OPENSPEC_NO_UPDATE_CHECK=1` and
    `OPEN_SPEC_INTERACTIVE=0`.

## 6. Design C — seeing it (076/077, reused)

- **The Map.** Stages come from the schema plus the workflows:
  - **Plan:** explore → propose (or new → continue/ff) → specs, design → tasks;
  - **Build:** apply, then verify;
  - **Finish:** sync, then archive (bulk-archive).

  Edges come from the schema's `requires` and the skills' handoffs. Paths are taken from upstream's
  `docs-lab/workflows.md`: "quick change" is propose → apply → archive; "explore first"; "step by step" is new →
  continue… Nodes are dimmed when their workflow is not selected.
- **Inside a workflow.** Steps come from each skill's numbered steps, and gates from the stops listed in §1. There are
  no sub-agents. Settings are the `config.yaml` rules for that workflow's artifacts and the operation guidance.
- **People:** none. OpenSpec has no personas, and the tab is not offered.

## 7. Design D — customising (078, reused)

The writer for OpenSpec is `openspec/config.yaml`:

- `context`;
- `rules.<artifact>` (append, remove, edit);
- `operations.apply|archive.guidance`.

It keeps the user's comments where it can. YAML round-trips poorly, so it edits only the keys it changes, and its
preview shows the diff as BMAD's does.

**Structural change** — a different artifact graph — is a schema fork: `openspec/schemas/<name>/`. That is exactly
BOS's 051 fork, and the pack's fork writes OpenSpec's own format and sets `schema: <name>` in `config.yaml`. The
fork is a second phase (§10), because it touches 051's authoring.

## 8. Generic BOS changes this needs (no OpenSpec code in core)

| Capability | Why | Shape |
|---|---|---|
| **Release-supplied descriptor** | Phases and artifacts derived from upstream's schema | a `descriptor` overlay in a release, validated like a pack's `method.json` |
| **Method tools on PATH** | OpenSpec's skills require its CLI | release `runtime/bin/*` mounted read-only in `run_command`, prepended to PATH, for runs the method governs; env from the pack |
| **A method without a runtime gets no Install button** | D6 | `MethodSetupPanel` hides the runtime column when `projectRuntime` is absent |
| **Optional artifacts unblock their dependents** | D1 — already expressible: `optional`/`else: "na"` | none — the descriptor fix |

## 9. Decisions needed (Alex)

1. **Version:** target 2.1.1, the current release, as with BMAD — not the unreleased router skill?
2. **Skills:** replace BOS's hand-written `openspec-driver` with **OpenSpec's own 12 skills**, plus a thin BOS adapter
   skill for the harness facts, as BMAD's personas were replaced?
3. **CLI:** run the **real `openspec` CLI** in the sandbox — the standalone binary from the release, trusted at
   activation like BMAD's scripts? Without it OpenSpec's skills cannot work, and BOS keeps hand-transcribing.
4. **Archive in BOS:** the driver tells the user to archive outside BOS. With the CLI available, archive becomes an
   agent action. Which semantics:
   - `openspec archive --yes` (strict merge, all-or-nothing); or
   - the skill's lenient sync?
5. **Units:** OpenSpec's workflows as checkboxes (core required, the six extended optional)?
6. **Setup and customisation:** Setup offers project context and per-artifact rules as defaults; customising edits
   `openspec/config.yaml` per project. Schema forks are a later phase?
7. **Defects D1–D7:** fix them in this work, test-first (D2 and D3 are security-relevant read-only gaps)?

## 10. Slices (after the decisions)

| Slice | What |
|---|---|
| 081 | **Defects.** D1 (descriptor), D2/D3 (one archive guard in spec-fs, per Project), D4 (detection wired, and a longest-specific match instead of alphabetical), D5, D6, D7 (tests read the shipped descriptor from a fixture copy, not by skipping) |
| 082 | **Releases + generated descriptor + method tools on PATH** (generic) and the pack's `upstream.js` |
| 083 | **Workflows as modules, Setup, `openspec/` runtime on bind, `config.yaml` render** |
| 084 | **Map + inside view** from the schema and skills |
| 085 | **Customise `config.yaml`** |
| later | **Schema fork ↔ 051** |

## 11. Decisions (Alex, 2026-11-22)

| # | Answer | What it means here (checked against OpenSpec's own docs and skills) |
|---|---|---|
| Q1 | yes | Target **2.1.1**, the current release. Nothing unreleased (router PR #2287 out). |
| Q2 | yes | **OpenSpec's own 12 skills** replace `openspec-driver`; a thin BOS adapter skill carries only harness facts. |
| Q3 | "yes if we have to" | We have to: every OpenSpec skill drives the CLI, and stops without it. The **standalone binary** is OpenSpec's own install route (1.15, `openspec install`). It comes from the release, checksum-verified, trusted at activation, and is on PATH only for runs OpenSpec governs. |
| Q4 | "align with how OpenSpec works" | Archive is **OpenSpec's archive skill**: check the target, sync inline with the sync workflow, verify, then `mv` into `changes/archive/YYYY-MM-DD-<name>/`, with its "Sync now / Archive without syncing / Cancel" gate. BOS adds no archive mechanism; it stops telling the user to archive outside BOS. |
| Q5 | "if that is how OpenSpec intends it, otherwise what OpenSpec intends" | OpenSpec's **profile**: all 12 workflows as checkboxes, the core six checked by default, **any** of them may be unchecked ("you can also uncheck core workflows"), and selecting archive (or bulk-archive) brings sync. None is required. |
| Q6 | "everything now, including schema forks if part of OpenSpec" | All of it now. `config.yaml` (context, rules, operation guidance) **and schema forks**, which are core OpenSpec: a project's `openspec/schemas/<name>/` shadows the built-in, `config.yaml` `schema:` selects it, and new changes follow it (each change keeps its own `.openspec.yaml` schema). |
| Q7 | yes | Fix D1–D7, test-first. |

### What Q6 changes in the design

OpenSpec's workflow is **per project**, not per pack: the artifacts and their order come from the schema that project
resolves. That resolution is the change's `.openspec.yaml`, then `config.yaml`'s `schema`, then the project's
`openspec/schemas/<name>/`, then the package.

So BOS's descriptor for an OpenSpec home must be **derived from that home's resolved schema**, not hand-written. That
is one generic capability: a method source may supply the descriptor for a home, `descriptorFor({ roots, projectRoot })`
(§8's "release-supplied descriptor", made per home).

- A fork made in BOS is OpenSpec's fork: `openspec/schemas/<name>/` in the project, selected in `config.yaml`. BOS's
  own 051 fork store (`data/workflows/`) is not used for OpenSpec — the method's own mechanism, as with BMAD's
  overrides.
- The Workflow editor's structural edits (051 `applyWorkflowEdit`) edit, for an OpenSpec home, that project's fork's
  `schema.yaml` through the pack's writer, behind the store's gate (079).

### Q8 (2026-11-22): where OpenSpec can run

The question: OpenSpec's CLI finds its root by the nearest `openspec/` folder. A registered repository fits (its
store is `<repo>/openspec`). `user-specs` and item stores keep `changes/` and `specs/` at their own root.

Alex: **"Registered repositories only."** OpenSpec binds to a registered repository — OpenSpec's own model, one
repository with one `openspec/` root. Binding `user-specs`, an item or a marketplace store to it is refused, with
the reason. That needs a generic `storeKinds` on a descriptor (083). No live store was bound to OpenSpec, so nothing
migrates.

## 12. Slices

| Slice | What |
|---|---|
| **081** | **Defects D1–D7** (and the inferred `.openspec.yaml` leaf). Test-first. |
| **082** | **Releases + method tools on PATH** (generic) + the pack's `upstream.js`: skills, schemas and the standalone binary. Driver replaced by OpenSpec's skills + adapter. |
| **083** | **Workflows as the profile** (12 checkboxes, sync implied by archive — needs a generic "implies" on modules), `openspec/` runtime on bind, Setup → `config.yaml` defaults. |
| **084** | **Per-home descriptor from the resolved schema** (generic `descriptorFor`), Map and inside view from schema and skills. |
| **085** | **Customise:** `config.yaml` (context, rules, guidance) and **schema forks** (create a fork, edit it, select it), through the pack's writer behind the store's gate. |

**Status (2026-11-22):** 081–085 implemented on `bos/openspec-pack` (BOS, the marketplace, `user-specs`), each
test-first, and checked end to end against the real OpenSpec plugin through BOS's routes. Not merged; awaiting
review.
