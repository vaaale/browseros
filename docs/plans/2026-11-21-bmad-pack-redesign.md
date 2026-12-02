# BMAD pack redesign — releases, setup, and a workflow you can see

**Mockup**: [`2026-11-21-bmad-pack-redesign-mockup.html`](2026-11-21-bmad-pack-redesign-mockup.html) — eight states:
install form, modules & updates, update preview, Map, inside a workflow, people, agent skills (groups, none), agent methods.
**Status**: Proposal (analysis + design), 2026-11-21. Decisions Q1–Q7 recorded in §10.
Mockups wait for further requests from Alex (to be discussed). Not yet a spec; the
next step is the spec pipeline (§9).
**Touches**: the `bmad` marketplace item (`bos-marketplace/items/bmad`, its own spec
`048-bmad-pack` in `spec/`) **and** BOS core (method-pack layer `045`, workflows `051`,
the Marketplace install flow).

The asks:

1. Update BMAD from within the pack, **without modifying the pack itself**.
2. Replace the comma-separated module prompt with a usable chooser.
3. Make BMAD's real workflow — personas, steps, sub-agent fan-outs, review loops —
   visible in Build Studio, so the user understands it and can customise it properly.

---

## 1. What BMAD actually is (upstream, verified against the packages)

Read from `bmad-method@6.12.0` and `@6.12.4` (npm), the module repos at the GitHub tags
the upstream installer actually installs, and an unreleased `main` snapshot
(`e435a2257`, 2026-11-12). Extracted copies: `/tmp/bmad-research/`.

### 1.1 A catalog of tools, not a pipeline

BMAD 6.12 is about 30 skills in three groups: **core** (help, customize, brainstorming,
party-mode, advanced-elicitation, review, forge-idea, deep-recon), **plan** (brief,
prfaq, prd, ux, architecture, epics-and-stories, sprint-planning, spec, project-context)
and **ship** (build, build-auto, code-review, walkthrough, qa-e2e, retrospective,
correct-course).

Upstream says outright: *"These are independent tools, not stages."* How much process a
piece of work gets depends on its size ("Size Follows the Intent"), with four nested
paths:

| Path | What runs |
|---|---|
| Trivial change | Edit directly, no BMAD |
| One feature | One **Build** run |
| An epic | **Build** once per story |
| A product | brief → PRD → (UX) → architecture → epics → sprint planning → Build per story |

How much ceremony a Build run gets is decided *inside* Build at step 2. It takes
`route: oneshot` (short spec, one reviewer) or `route: dispatch` (full spec, three
reviewers).

The order is **machine-readable**. Each module ships a `module-help.csv`:

```
module,skill,display-name,menu-code,description,action,args,phase,preceded-by,followed-by,required,output-location,outputs
BMad Method,bmad-prd,Create Edit and Review PRD,PRD,"…",,,2-planning,bmad-product-brief,,true,planning_artifacts,prd
BMad Method,bmad-build,Build,BD,"…",,,ship,bmad-sprint-planning,bmad-code-review,true,implementation_artifacts,spec and project implementation
```

`required` is the only hard gate. `preceded-by` and `followed-by` are suggestions.
`outputs` under `output-location` is how `bmad-help` detects progress.

### 1.2 Five personas, each a menu over the tools

Each persona is an **agent skill** with a `[[agent.menu]]` that maps menu codes to
workflow skills:

| Persona | Menu |
|---|---|
| Mary 📊 Analyst | brainstorming, deep-recon (×5 research types), brief, prfaq, project-context |
| John 📋 PM | prd, epics, readiness (sprint-planning), correct-course |
| Sally 🎨 UX | ux |
| Winston 🏗️ Architect | architecture, readiness |
| Amelia 💻 Dev | build, qa, code-review, sprint-planning, retrospective |

### 1.3 Inside the workflows: sub-agent topologies

This is the part no one can see today. Every topology below is stated in the skill
text.

| Workflow | Shape |
|---|---|
| **Build** | step 1 context sub-agent → step 2 plan: research sub-agents ×N, **human approval** → step 3 **one implementer** sub-agent with fresh context (the spec is its only input) → step 4 **three reviewers in parallel** (blind-hunter, edge-case-hunter, verification-gap) → triage. Triage routes `intent_gap`→step 2, `bad_spec`→revert and re-implement, `patch`→**re-engage the same implementer**; capped at 5 rounds, then HALT to the human. |
| **Build-auto** | Same graph, unattended, plus a 4th reviewer (intent-alignment). Blockers end with `status: blocked`. |
| **Code review** | 3–4 parallel reviewers → triage → present. Failed layers are recorded. |
| **Review** | One sub-agent per *lens*. Independent lenses run in parallel; dependent lenses (`after = "structure"`) run after their target. |
| **PRD / UX / Architecture / Brief** | Extraction sub-agents per source (the parent never ingests sources) → research sub-agents → reconcile sub-agent per input → **finalize gate**: rubric walker + `finalize_reviewers` + `doc_standards` (which calls *Review*, so it nests). |
| **Party mode** | `session` (one model voices all) / `subagent` (a standing agent per persona, re-addressed every round) / `agent-team`. |
| **Deep recon** | Plan gate → rounds of N researchers (2/3/6, max 10) behind a "research firewall" → verifiers as material lands → optional red-team → citation check. |
| **PRFAQ** | Artifact analyzer ∥ web researcher. |
| **Retrospective** | Evidence sub-agents → a *Party mode* discussion. |

Step-file skills (`steps/step-NN-*.md`, loaded one at a time): build, build-auto,
code-review, create-epics-and-stories, walkthrough.

### 1.4 BMAD's own customisation model

- Each shipped `customize.toml` is headed **"DO NOT EDIT — overwritten on every
  update"**.
- Overrides are sparse TOML outside the shipped files:
  - `_bmad/custom/<skill>.toml` (team, committed)
  - `_bmad/custom/<skill>.user.toml` (personal)
- The merge (`resolve_customization.py`):
  - scalars: the later layer wins;
  - tables: deep-merged;
  - arrays of tables keyed by `code`/`id`: replace a matching entry, otherwise append;
  - all other arrays: append.
- Nothing can be removed, but a keyed entry with an empty `instruction` disables it.

**The sub-agent sets are themselves customisable data**, which is what makes them
visualisable and editable:

| Key | What it holds |
|---|---|
| `workflow.review_layers` | Build, code review |
| `workflow.lenses` | Review |
| `workflow.finalize_reviewers`, `doc_standards` | PRD, UX, architecture, brief |
| `workflow.party_members`, `party_groups` | Party mode |
| `workflow.research_types`, `subagents`, `red_team` | Deep recon |
| `agent.menu`, `persona`, `principles`, `persistent_facts`, `activation_steps_*` | Personas |

Central config is layered the same way: `_bmad/config.toml` → `config.user.toml` →
`custom/config.toml` → `custom/config.user.toml`. It is written by the installer from
each module's `module.yaml` questions:

| Module | Questions |
|---|---|
| core | user name, communication language, document language, output folder |
| bmm | skill level (single-select), planning, implementation and knowledge folders |
| cis | visual tools (multi-select) |
| tea | about 14 questions |

### 1.5 Where upstream is going

| | |
|---|---|
| npm `latest` | `6.12.4` (2026-10-14); since 6.12.0, fixes only |
| Modules | Installed from **GitHub tags** via `bmad-modules.yaml`, not npm: bmb **v2.2.2**, cis **v0.3.2** (pinned), tea v1.27.2 (pinned), gds v0.7.2, bmad-loop v0.13.2. The npm packages `bmad-builder@1.1.0` and `bmad-creative-intelligence-suite@0.1.9` are stale |
| `main` (unreleased "v7") | Retires prd, brief, prfaq, spec, epics, sprint-planning and correct-course in favour of `bmad-facilitate` + a PO persona. Replaces `module-help.csv` with markdown help and `module.yaml` with `bmod.toml`. Introduces `{active_initiative}` output folders. The customize merge is unchanged |

**Consequence:** any design that hand-maintains BMAD's structure in BOS breaks at v7.
The design must **derive** structure from the release, through an importer that is
versioned *per upstream format*.

---

## 2. The pack as it is — defects found

Every item below was verified in code. Grouped by the ask it blocks.

### 2.1 Updating

- **U1. The update runs outside BOS.** `tools/import-upstream.mjs` needs a developer
  in the `bos-marketplace` checkout, plus a commit and a marketplace sync. The user
  docs present it as "one command".
- **U2. Modules come from the wrong source.** The importer `npm pack`s bmb and cis.
  Upstream installs them from GitHub tags. Result: all ten CIS skills are
  `notRendered` (CIS 0.1.9 predates `SKILL.md`), and BMB is two major versions
  behind.
- **U3. Nothing derives from the release.** `method.json`'s ten phases, the artifact
  predicates, the driver's tables and the personas are hand-written. A re-import
  updates none of them, and a renamed upstream skill silently breaks routing. The
  importer never prunes removed skills.
- **U4. Version strings disagree.** `bos-plugin.json`, eight
  `module-manifest.toml`, `marketplace.json` and `plugin/index.js` still say
  `6.13.0-next`; `upstream.json` says 6.12.0.

### 2.2 Module chooser

- **M1. The chooser is a text prompt.** `src/apps/marketplace/index.tsx:226-240` is a
  `window.prompt` taking a comma-separated list.
- **M2. The catalog and the pack disagree.** The catalog offers bmm/bmb/cis
  (`marketplace.json:49-66`); `method.json` declares only bmm. Picking bmb or cis is
  dropped with a `console.warn` (`src/lib/marketplace/client.ts:1093-1100`).
- **M3. Client and server disagree on defaults.** The client uses
  `default !== false` (`index.tsx:229`); the server uses truthy `default`
  (`modules.ts:50`).
- **M4. Reinstall pre-fills the wrong selection, and deselection does nothing.**
  Reinstall pre-fills the *defaults*, not the stored selection. A module deselected on
  reinstall keeps its agents registered until restart: `registerPackAgentRoot` only
  sets, and only uninstall unregisters (`install.ts:115,264`; found by reading, not
  yet reproduced).
- **M5. Module config does not exist.** `requiresConfig` renders the label "(needs
  configuration)" and does nothing else. No module question is ever asked.
- **M6. Modules filter agents only.** Every skill is seeded regardless of the
  selection (`install.ts:158`).

### 2.3 Running

- **R1. BMAD's config is never written.** `_bmad/config.toml`, `_bmad/bmm/config.yaml`
  and `_bmad/_config/bmad-help.csv` are never created (the importer drops
  `module.yaml` and `module-help.csv`).
  - `config_utils.py:21` raises `required TOML file not found`, so **`bmad-build` and
    `bmad-build-auto` halt on their first command**.
  - `resolve_config.py` fails for about 10 more skills.
  - `bmad-help` has no catalog.
  - Party mode and retrospective have no roster.
- **R2. The runtime installs only on request.** `_bmad/` exists only if someone calls
  `methods_project_runtime`. The driver calls it by the wrong name
  (`method_project_runtime`).
- **R3. No skill tells the agent how to spawn sub-agents in BOS.** Their instructions
  are harness-generic.
  - BOS's `agent_delegate` cannot **re-engage** a delegate, which Build's patch loop
    and Party mode's subagent mode require.
  - `MAX_DELEGATE_DEPTH = 2` collides with nesting: persona (1) → review (2) → lenses
    are blocked.
- **R4. Personas exist twice.** They are hand-written delegate-only `AGENT.md` files
  (no `run_command`, so they cannot run any `uv` script) *and* upstream agent skills.
  This is listed as undecided in `spec/tasks.md`.
- **R5. Phase predicates check filenames upstream never writes.** Most phases can
  only become "done" through the hand-written `bmad-bos-*` skills.

  | Phase checks | Upstream writes |
  |---|---|
  | `product-brief.md` | `briefs/…/brief.md` |
  | `architecture.md` | `ARCHITECTURE-SPINE.md` |
  | `ux.md` | `DESIGN.md` + `EXPERIENCE.md` |
  | `spec.md` | `specs/spec-<slug>/SPEC.md` |
  | `review.md` + APPROVED | nothing |
  | `retrospective.md` | `epic-N-retro-<date>.md` |

### 2.4 Seeing and customising

- **V1. The canvas cannot show BMAD's shape.** It draws phases in one serial row
  (`WorkflowCanvas.tsx:119-129`) in declared order. It cannot show lanes,
  parallelism, loops, human gates, personas, sub-agents or step files. Skills appear
  only in the inspector; roles appear nowhere.
- **V2. BMAD is hard-coded in BOS core.** `WorkflowCanvas.tsx:879-886` prints
  `_bmad/custom/<id>.toml` / `bmad-customize` for any pack. `phase-skill.ts:99`
  assumes the filename `customize.toml`. Both break `051`'s "BOS owns the graph, the
  pack owns the vocabulary".
- **V3. Customising BMAD's real surface means hand-writing TOML.** Today that is the
  only way to change which reviewers run, a persona's menu, or a template. The
  canvas's overlay prompt editor is *withheld* for exactly these skills
  (`WorkflowCanvas.tsx:622`).
- **V4. The descriptor cannot carry BMAD's paths.** `workflows[]` carry no phases of
  their own, so trivial / feature / epic / product exist only as driver prose.

---

## 3. Constraints the design keeps

- **The `051` split holds.** BOS owns the graph, the rendering and structural
  validation. The pack owns the vocabulary: what a review layer *is*, what TOML to
  write. Anything BMAD-specific lives in the item (descriptor or plugin), never in
  `src/`. That fixes V2 rather than adding to it.
- **No second merge engine.** BMAD's resolver stays the only thing that merges
  BMAD's customisations. BOS never re-implements `structural_merge`. `051` refused
  that, correctly.
- **Customisations never live in the pack, and updates never edit it.** This is the
  user's first ask, and also `051`'s rule.
- **One mechanism per concept.** One release store, one module/config form (used at
  install *and* afterwards), one customisation writer (canvas and agent both call
  it), one skill seeding function.
- **Derive, don't transcribe.** Everything upstream states in data is read from the
  release:
  - the catalog (`module-help.csv`)
  - the install questions (`module.yaml`)
  - the sub-agent sets (`customize.toml`)
  - the step files

  Only what upstream says *in prose* is authored, and it is checked against each new
  release.

---

## 4. Design A — the pack carries releases (update without touching the pack)

### 4.1 Split the item into an adapter and releases

```
items/bmad/                    ← the PACK: BOS adapter, changes only when BOS integration changes
  method/adapter.json          ← what BOS adds: lanes, paths, role mapping, unit layout (§6, §7)
  method/annotations/<skill>.json  ← prose-only topology, per skill (§6.3)
  method/skills/bmad-driver, bmad-bos-*      ← BOS-authored skills (unchanged ids)
  method/bundled/<version>/    ← the release shipped with the pack (offline install)
  plugin/                      ← importer + updater + customisation writer + config renderer

data/app-data/bmad/            ← sdk.data — RELEASES live here, never in the pack
  releases/6.12.4/
    skills/<id>/…              ← upstream skills (core + selected modules)
    runtime/scripts/…
    catalog.json               ← merged module-help, normalised
    modules.json               ← module.yaml questions + agent roster, normalised
    method.json                ← GENERATED descriptor (adapter + catalog)
    provenance.json            ← package versions, tags, sha256 of every file
  active.json                  ← { "release": "6.12.4", "previous": "6.12.0" }
```

The pack keeps shipping one vendored release (`bundled/`), so installation works
offline and is reproducible. Updating **adds a release to `app-data`** and moves the
`active` pointer. The pack directory is never written, and `git status` of the
marketplace repo stays clean. That is the user's ask, stated as a test.

### 4.2 The update flow (in BOS, by the user)

**Build Studio → Methods → BMAD → "Updates"** (and the agent tool
`methods_update`, which goes through the same code):

1. **Check.**
   - Read the npm dist-tags for `bmad-method`.
   - Read that release's `bmad-modules.yaml` to resolve each selected module to its
     *pinned* GitHub tag, exactly as upstream's installer does.
   - Show "6.12.4 available (installed 6.12.0)".
2. **Stage.** Download into `releases/.staging-<ver>/` and run the importer for that
   upstream *format*. The importer is a versioned module in the plugin:
   `importers/v6.mjs` now, `v7.mjs` later. It produces the normalised files above and
   a generated `method.json`.
3. **Preview** — the update report, before anything changes:
   - skills added, removed or renamed;
   - `customize.toml` keys added or removed per skill;
   - **the user's existing overrides that reference keys or ids that no longer
     exist**, checked in every bound project's `_bmad/custom/`;
   - adapter annotations that went stale (§6.3);
   - **Python scripts that changed, shown as a diff**. A release is code that agents
     will run with `uv`, so accepting an update is a trust decision and is presented
     as one;
   - descriptor phase changes, which affect the units' state.
4. **Activate.** One atomic pointer write. Skills are re-seeded through the existing
   `seedPackBundledSkills`, now pointed at the active release root. Every bound
   project's `_bmad/scripts` is re-synced; `_bmad/custom` is never touched (§5.3).
5. **Roll back.** The previous release is kept. "Roll back to 6.12.0" is the same
   pointer write.

**BOS core change (generic, every pack benefits).** A *method release source*,
registered by a pack plugin with
`sdk.registerMethodSource({ check, stage })`. BOS owns everything around it:

- the release store layout;
- staging, validation, activation and rollback;
- skill re-seeding;
- the preview UI.

`methodPackRoot(id)` is the one place that resolves "where this pack's content is",
and it returns the active release root. spec-kit and OpenSpec are upstream projects
with releases too, and can adopt the same mechanism later.

**Validation before activation** reuses `051`'s rule that every shipped pack validates
clean (SC-014): the generated descriptor must validate, every phase's skills must
exist in the release, and every adapter reference must resolve. If any of this fails,
the release stays staged, the report names the failure, and nothing is activated.

> Not a second install mechanism: a release is **content of one installed item**,
> versioned inside that item's data. Skills still reach `data/skills/` through the one
> seeding function as read-only symlinks, now pointing at
> `app-data/bmad/releases/<v>/skills/<id>`. `data/system/bmad` stays the one install
> symlink.

### 4.3 v7

The importer seam handles v7. A `v7` importer reads `bmod.toml`, `roster.toml` and
`help/help.md`, then emits the same normalised `catalog.json` and `modules.json`.
Nothing past the importer changes. **Recommendation:** ship v6 now and build v7 when it
reaches npm `latest`. The update check offers the stable channel only, and `next` is
opt-in per update.

---

## 5. Design B — modules and setup as a real form

### 5.1 One form, used twice

The data comes from the release's `modules.json`, which is normalised from upstream's
`module.yaml`. The catalog entry in `marketplace.json` is **generated from the bundled
release** at publish time. A test asserts the two agree, which fixes M2 for good.

The form is a generic component; it knows nothing about BMAD. It renders:

- the declared modules as **checkboxes**: label, one-line description, counts
  (personas / workflows), version, and "required";
- for each *checked* module, that module's **questions**, by type:

  | Question type | Rendered as |
  |---|---|
  | text with default | input |
  | `single-select` | radio group |
  | `multi-select` | checkbox group |
  | `scope: user` | marked "just for you" |

It is used:

- **At install:** it replaces `window.prompt`.
- **After install:** Build Studio → Methods → BMAD → **Modules & settings**. The same
  component is pre-filled with the *stored* selection and answers (fixes M4).

```
┌ Install BMAD Method ──────────────────────────── release 6.12.4 ┐
│ Choose what to install. You can change this later in            │
│ Build Studio → Methods → BMAD.                                  │
│                                                                 │
│ [■] BMad Method                    5 personas · 17 workflows    │
│     Agile planning and delivery — brief, PRD, architecture,     │
│     stories, build and review.                    required      │
│ [ ] BMad Builder                   2 personas · 5 workflows     │
│     Create your own BMAD agents, workflows and modules.         │
│ [ ] Creative Intelligence Suite    5 facilitators · 5 workflows │
│     Brainstorming, design thinking, storytelling, innovation.   │
│ [ ] Test Architect (TEA)           1 persona · 9 workflows      │
│     Risk-based test strategy, ATDD, traceability.               │
│ [ ] Game Dev Studio · BMad Loop …  (every module in the registry) │
│                                                                 │
│ ▾ Settings — BMad Method                                        │
│   Your name               [ Alex                        ]       │
│   Chat language           [ English                  ▾ ]  just for you │
│   Document language       [ English                  ▾ ]       │
│   Experience level        ( ) Beginner (•) Intermediate ( ) Expert │
│   Planning documents go   [ _bmad-output/planning-artifacts ]   │
│                                                                 │
│                                       [ Cancel ]  [ Install ]   │
└─────────────────────────────────────────────────────────────────┘
```

*(Counts in the mockup are illustrative. The real ones, and the full module list (§10.1), come from the release's registry.)*

### 5.2 Selection means something

- **Modules filter skills as well as agents (M6).** Each release skill records its
  module, and `seedPackBundledSkills` seeds only those of selected modules (plus
  core).
- **Deselection unregisters immediately (M4).** Re-applying a selection reconciles
  roots: register the new set, unregister the rest.
- **Client and server share one `isDefaultModule()` (M3).**

### 5.3 Answers become BMAD's real config (fixes R1, R2)

Stored answers live in `data/system/config/bmad/setup.json` (team answers and
user-scope answers apart). The pack plugin's **config renderer** writes BMAD's own
files into a project's `_bmad/`:

- `config.toml` and `config.user.toml`, rendered as upstream's
  `manifest-generator.js` does: `[core]`, `[modules.<code>]`, `[agents.<code>]`;
- `_config/bmad-help.csv`, from `catalog.json`;
- the legacy `bmm/config.yaml` that 16 skills still read.

`custom/config.toml` and `custom/config.user.toml` are created once and never
rewritten (upstream semantics).

The runtime install becomes **automatic**. Binding a store or project to BMAD, and
activating a release, both sync `_bmad/` for that project's repository. The explicit
tool stays for repair. A bound project without a valid `_bmad/config.toml` is reported
by the existing bind preflight, naming the fix, instead of halting inside the first
Build.

---

## 6. Design C — the workflow you can see

Three zoom levels in Build Studio's workflow view, all generic, all fed by data the
pack derives. The current serial canvas becomes level 1's degenerate case: one lane,
no soft edges, which is exactly what spec-kit is.

### 6.1 Level 1 — the Map (the whole method)

```
 BMAD Method · release 6.12.4            Path: ( ) Small change (•) Feature ( ) Epic ( ) Product
 ─────────────────────────────────────────────────────────────────────────────────────────────
 ANALYSIS          PLANNING             SOLUTIONING              IMPLEMENTATION
 ┌───────────┐     ┌───────────┐        ┌──────────────┐         ┌────────────┐   ┌────────────┐
 │📊 Brief    │┄┄┄▶│📋 PRD   ★ │───────▶│🏗️ Architecture│┄┄┄┄┄┄┄┄▶│💻 Build  ★ │┄┄▶│💻 Code     │
 │ brief.md ✓ │     │ prd.md ✓  │        │ SPINE.md …   │         │ ⇉3 ↺5 ✋   │   │   review ⇉4│
 └───────────┘     └─────┬─────┘        └──────┬───────┘         └─────┬──────┘   └────────────┘
 ┌───────────┐           ┊              ┌──────▼───────┐               ┊          ┌────────────┐
 │📊 PRFAQ    │     ┌─────▼─────┐        │📋 Epics &    │┄┄┄▶ Sprint ┄┄┄┘          │💻 Retro    │
 └───────────┘     │🎨 UX       │        │   stories    │     planning ★           └────────────┘
 ┌───────────┐     └───────────┘        └──────────────┘
 │📊 Research │
 └───────────┘
 ANYTIME   Help · Spec · Party mode · Review · Elicitation · Brainstorming · Project context · Customize
 ─────────────────────────────────────────────────────────────────────────────────────────────
 ── required before   ┄┄ usually followed by   ★ required   ⇉N parallel sub-agents   ↺ review loop   ✋ waits for you
```

| Element | Source |
|---|---|
| Nodes (one per workflow skill) | `catalog.json` |
| Lanes | Catalog `phase`, normalised through the adapter's lane map. Upstream mixes `plan`, `2-planning`, `ship` and `anytime`; the adapter maps them onto four lanes plus "anytime" |
| Edges | Solid = `required` + `preceded-by` (the only hard gate); dotted = `followed-by` / `preceded-by` (suggestion) |
| Persona badge | Derived from every persona's `agent.menu`, so "who runs this" is upstream's own answer |
| Artifact chips with ✓ | The unit's outputs, from the catalog's `outputs` / `output-location` resolved through the project's config |
| Topology glyphs (⇉ ↺ ✋) | Summarised from level 2 |
| **Path selector** | Highlights the nodes a path uses and dims the rest. Paths are authored in `adapter.json` (upstream states them only in prose) and validated against the catalog at every update |

**BOS core change.** Phases gain `lane?`, `suggests?: string[]` (soft edges),
`persona?` and `topology?` (a reference, §6.2). The layout becomes lanes, with layers
by hard edges. The workflows' `paths` become a descriptor field: a named subset of
phases. spec-kit and OpenSpec render unchanged; SC-010 still holds.

### 6.2 Level 2 — Inside a workflow (double-click a node)

```
 Build  ·  bmad-build  ·  run by 💻 Amelia                     route chosen at step 2: oneshot | dispatch
 ───────────────────────────────────────────────────────────────────────────────────────────────
  ① Clarify ─────▶ ② Plan ─────────────▶ ✋ Approve ──▶ ③ Implement ─────▶ ④ Review ───────────▶ ⑤ Present
   │ context          │ ⇉ research ×N        spec          │ implementer        │ ⇉ Blind hunter        │
   │ sub-agent        │   (summaries only)                 │ (fresh context,    │ ⇉ Edge-case hunter    │
   │ (epic-N-ctx)     │                                    │  spec only)        │ ⇉ Verification gap    │
                                                                               │ ◇ Triage              │
             ▲                                    ▲             ▲              │
             └──── intent_gap (revert) ───────────┼─────────────┼──────────────┤
                                  bad_spec (revert, amend) ─────┘              │
                                       patch (re-engage implementer) ──────────┘   ↺ max 5, then ✋
 ───────────────────────────────────────────────────────────────────────────────────────────────
 Selected: ⇉ Edge-case hunter            Customisable · workflow.review_layers["edge-case-hunter"]
   Runs when   review_mode = "full"                                         [ Edit ]
   Prompt      review-prompts/edge-case-hunter.md                           [ View ] [ Use my own ]
   [ Disable this reviewer ]   [ + Add a reviewer ]          Applies to: (•) this project ( ) just me
```

Vocabulary (BOS-generic, drawn the same for any pack):

| Glyph | Meaning |
|---|---|
| **step** | A box, numbered. A step file, where one exists |
| **⇉ spawn** | A sub-agent. Parallel siblings are stacked; a sequential spawn is inline |
| **✋ human gate** | Waits for the user |
| **◇ decision** | Routes with labels; back-edges are drawn below, with their cap |
| **customisation point** | Any element backed by a `customize.toml` key, shown with that key |

### 6.3 Where the topology comes from

Most of it is derived; only what upstream leaves in prose is authored.

| Element | Source | Updates itself? |
|---|---|---|
| Steps and their order | `steps/step-NN-*.md` (or root `step-NN-*`) filenames + first heading | yes |
| Parallel reviewer / lens / finalize / party / research sets | `customize.toml` arrays (`review_layers`, `lenses`, `finalize_reviewers`, `doc_standards`, `party_members`, `research_types`) **after merging the project's overrides** | yes, and it shows the user's *effective* workflow |
| Nesting (finalize → Review → lenses) | `doc_standards = "skill:bmad-review …"` references | yes |
| Spawns not in config (implementer, research, extractors), human gates, decision routes, loop caps | `method/annotations/<skill>.json` in the adapter | **no**, so checked |

The annotations are the one hand-maintained part. They are small (only Build,
Build-auto, Code review, Review, the four planning workflows, Party mode, Deep recon
and PRFAQ have non-trivial shapes) and **validated at every update**: an annotation
naming a step, file or key the new release no longer has is listed in the update
preview (§4.2), and that workflow's level 2 renders with a "topology out of date"
banner. The staleness is shown, not hidden. Authoring an annotation update is an agent
task, given the diff.

**BOS core change.** A generic `Topology` contract (`src/lib/specs/method/topology.ts`,
framework-free) with step, spawn, gate, decision, edge and customisation-point
elements. The pack's plugin produces it (`registerMethodSource` → `topology(skillId,
projectRoot)`); BOS validates and renders it. No BMAD code in `src/`.

### 6.4 Level 3 — the people (persona view)

A side panel listing each persona with icon, role, communication style, principles
and their **menu** (code → workflow). Each menu item is clickable and opens that
workflow's level 2. This is the answer to "who does what". The data is the agent
skills' `customize.toml` `[agent]` tables, after merging overrides.

---

## 7. Design D — customising what you see

### 7.1 One writer, two callers

Every editable element on levels 1–3 is a **customisation point**: a skill plus a key
path plus a kind (scalar, keyed entry, append list). Edits go to **one** function in the
pack plugin, `customize.apply(projectRoot, scope, skill, edit, {dryRun})`. It:

1. composes the **sparse** override (never a copy of the base; copying freezes
   today's defaults, as upstream warns);
2. writes `_bmad/custom/<skill>.toml` (scope *this project*) or `<skill>.user.toml`
   (scope *just me*, gitignored, per upstream);
3. runs BMAD's own `resolve_customization.py` on the result and returns the
   **effective** value, so the canvas shows what BMAD will actually do, computed by
   BMAD;
4. with `dryRun`, returns the diff and writes nothing.

The canvas calls it through a plugin route. The agent calls it through the upstream
`bmad-customize` skill, whose "write the file" step is pointed at the same tool. This
mirrors `applyWorkflowEdit`: one mechanism, two surfaces, identical refusals.

What the user can do, mapped to BMAD's real surface:

| On screen | Override written |
|---|---|
| Disable a reviewer or lens | keyed entry with `instruction = ""` |
| Add a reviewer (pick a skill, a prompt file or text) | append to `review_layers` / `finalize_reviewers` |
| Edit when a reviewer runs | the keyed entry's `when` |
| Use my own prompt / template | copy the file to `_bmad/custom/<skill>/…`, point the key (`*_template`, the layer's `instruction`) at it |
| Persona: style, principles, icon, menu items | `[agent]` scalars / `principles` append / `[[agent.menu]]` keyed by `code` |
| Facts every run should know | `persistent_facts` append (`file:` globs supported) |
| Steps to add before or after a workflow | `activation_steps_prepend` / `_append` |
| Output locations | the `*_output_path` scalars |

**Can't be removed:** BMAD's merge cannot delete a non-keyed list entry. The UI says so
at the point of the attempt instead of offering a button that will not work.

### 7.2 Beyond the customisation surface

- **Changing a workflow's step logic** is a new skill, which is upstream's own answer
  ("fork with bmad-builder"). BMB's workflow builder writes it to the user's skill
  store (`data/skills/`, user-owned), and a customisation point references it:
  `skill:my-review` in `finalize_reviewers`, a persona menu item, a Map node via the
  adapter's `extraNodes`.
- **Changing the method's shape** (drop the PRD, add a phase) is `051`'s fork. It works
  unchanged on the generated descriptor.

### 7.3 Upgrades keep customisations

Overrides live in the project repository, next to the specs they shape, so they are
versioned with them. Releases never touch them. The update preview (§4.2) lists every
override that a new release orphans; this is the one place an upgrade can silently
change behaviour, so it is made loud.

### 7.4 What leaves BOS core

The hard-coded BMAD text (`WorkflowCanvas.tsx:879-886`) and the `customize.toml`
filename assumption (`phase-skill.ts:99`) are replaced by the pack-provided
customisation points. V2 is gone.

---

## 8. Design E — running BMAD faithfully in BOS

These are the runtime gaps that make the visualised workflow a fiction if not fixed.

1. **BMAD workflows run in the Build Studio agent (depth 0), not inside delegated
   personas.** Personas are upstream's **agent skills** loaded into that agent, as
   upstream does. **All** hand-written persona `AGENT.md`s are deleted (Q2), which
   settles R4's open question. Sub-agents are then depth 1 and nested reviews (finalize →
   Review → lenses) are depth 2, within `MAX_DELEGATE_DEPTH`. The adapter's role
   mapping (`implementer → developer`) stays for BOS's own delegation.
2. **The harness contract lives in the driver skill (`bmad-driver`), which is always
   loaded with a bound BMAD workflow.** It maps upstream's generic instructions onto
   BOS:
   - "launch a context-free subagent" → `agent_delegate` with an ephemeral
     `local` agent;
   - "launch together, blocking" → several `agent_delegate` calls in one turn;
   - "the project root" → the store's repository;
   - `uv run` → `run_command` in that repository.

   This is BOS's vocabulary given to BMAD, *not* edits to upstream skills.
3. **BOS platform gap: re-engaging a delegate.** Build's `patch` route and Party
   mode's `subagent` mode need "continue the same sub-agent". `agent_delegate` is
   one-shot. Until BOS adds a continuation handle (a bos-core feature in its own
   right), the driver tells the agent to apply patches itself, and level 2 marks that
   route "runs in the main agent". It is drawn as what actually happens.
4. **`run_command` in the project repository.** It must reach the store's repository
   with `uv` and Python ≥ 3.11 (FR-025). *To verify:* that the Build Studio agent
   holds `run_command` and that its sandbox sees `repoRoot`.
5. **Units and BMAD's output folders (R5).** The generated descriptor's phase rules
   come from the catalog's *real* outputs (globs under BMAD's configured artifact
   folders), not invented filenames. Units follow the current release's own model:
   BMAD's epics and stories. BOS never re-points BMAD's folders (§10.2).

---

## 9. What changes where

| | BOS core (`user-specs`, bos-core) | The `bmad` item (`item-bmad` spec store) |
|---|---|---|
| Releases | `registerMethodSource`, release store, stage / validate / activate / rollback, `methodPackRoot` → active release, preview UI, `methods_update` tool | v6 importer (catalog, modules, skills, runtime, generated descriptor), module fetch from pinned GitHub tags, provenance |
| Modules and setup | Generic module + question form (install dialog + Build Studio panel), reconcile on change, skills filtered by module, one `isDefaultModule`, catalog/pack agreement test | `modules.json` from `module.yaml`; config renderer (`config.toml`, `config.user.toml`, `bmm/config.yaml`, `bmad-help.csv`); auto runtime sync on bind/activate |
| Visualisation | Lanes, soft edges, personas, paths in the descriptor; the `Topology` contract and the level 1–3 views; removal of the hard-coded BMAD text | `adapter.json` (lanes, paths), `annotations/*.json`, topology producer |
| Customisation | Generic customisation-point inspector that calls the pack | `customize.apply` writer (sparse TOML + resolver round-trip); `bmad-customize` pointed at it |
| Running | Delegate continuation (separate feature) | Driver harness contract; retire persona `AGENT.md`s; fix tool name; versions single-sourced |

**Delivery slices**, each test-first and each shippable:

0. **One allow-list rule** (§12), and removing the knowledge-base capability. It is
   independent of BMAD, ships first, and §11 builds on it.

1. **Make it run.** R1, R2 and the fixable M-defects: config renderer, automatic
   runtime, driver tool name, catalog/pack agreement, checkbox dialog with module
   questions, deselection reconcile. Every test drives the product path: the install
   route; a real Build start that today halts at `render_skill.py`. Persona
   `AGENT.md`s are replaced by the upstream agent skills (Q2).
2. **Releases.** Update, preview, activate and rollback, with every registry module
   from its pinned tag (Q5). This alone takes CIS from 0 to 10 skills, BMB to
   v2.2.2, and adds TEA and GDS.
3. **The Map.** Level 1 plus paths. The generated descriptor replaces the
   hand-written one.
4. **Inside a workflow + customisation.** Levels 2–3, the topology contract,
   annotations and `customize.apply`.
5. **Fidelity.** Delegate continuation (bos-core) and Party mode subagent mode.

Each slice goes through the spec pipeline (spec → Clarify → UI design / mockup →
Design → Plan & Tasks → Implement). The bos-core parts land as a new feature in
`user-specs/build-studio`. The item parts amend `048-bmad-pack`, or open a successor
feature in `item-bmad`. Slice 1's mockup and slice 3–4's mockup follow the style
guide §8a.

---

## 10. Decisions (Alex, 2026-11-21)

| # | Question | Decision | Effect on the design |
|---|---|---|---|
| Q1 | What "update from within the pack" means | **Fetch newer upstream BMAD** releases, stored outside the pack | §4 is the update mechanism. Customisation (§7) is a separate concern |
| Q2 | The hand-written persona agents | **Replace all.** Every persona becomes upstream's agent skill | §8.1. The five `modules/bmm/agents/*/AGENT.md` and their `module-manifest.toml` are deleted. `method.json` `roles` maps to agent-skill ids; `implementer → developer` stays, being BOS's own agent. The personas of every other module (BMB, CIS, TEA, GDS) arrive the same way, with nothing hand-written |
| Q3 | Where customisations live | **Only through BMAD's own mechanisms**: `_bmad/custom/<skill>.toml` / `.user.toml`, plus `custom/config*.toml` for central config | §7 as written. BOS writes sparse overrides and BMAD's resolver merges them. BOS never adds a layer of its own and never edits a shipped file |
| Q4 | How BOS units relate to BMAD's output folders | **As BMAD intends** | §8.5, restated below |
| Q5 | Which modules to offer | **Every module upstream offers.** The list is read from the active release's `bmad-modules.yaml`, never hard-coded | §5. Deprecated modules (`automator`, `wds`) stay hidden, as upstream's installer hides them. Pins are honoured. Caveats in §10.1 |
| Q6 | v7 | **Importer seam now**; the v7 importer when v7 is on npm `latest` | §4.3 |
| Q7 | Network fetch from the BOS server | **Yes**, as an explicit user action | §4.2. The preview shows script diffs before activation |

### 10.1 What Q5 brings with it

*(Skill counts are for the designers; the user only ever sees modules — §10.3.)*

The 6.12.4 registry's non-deprecated modules, at the tags upstream's installer
resolves:

| Code | Module | Tag | Skills | Notes |
|---|---|---|---|---|
| `bmm` | BMad Method | in `bmad-method` | ~30 incl. core | Required |
| `bmb` | BMad Builder | v2.2.2 | 13 | Agent, workflow and **module** builders, eval runner. 4 skill files name Claude Code tools (`AskUserQuestion`, `TodoList`); the harness contract (§8.2) maps them |
| `cis` | Creative Intelligence Suite | v0.3.2 (pinned) | 10 | 5 facilitator personas + 5 workflows; `visual_tools` multi-select question |
| `tea` | Test Architect | v1.27.2 (pinned) | 12 | v2+ requires upstream's v7 installer, so the pin stands until v7. About 14 install questions: the strongest test of the generic form |
| `gds` | Game Dev Studio | v0.7.2 | 33 | Largest module; its own personas and phases. The Map must group by module |
| `bmad-loop` | BMad Loop | v0.13.2 | skills + a Python engine | **Different in kind.** A deterministic orchestrator that drives an *external coding CLI* (`claude`, `codex`, `gemini`, …) in **tmux** sessions: pick story → implement → review → verify → commit. Its skills install like any other; its engine cannot run inside BOS as-is. *To discuss:* offer it with a clear "needs tmux and an external coding CLI" note, or treat a BOS driver for it as a later feature |

Two consequences for the design:

- **The Map (§6.1) needs a module dimension.** With 6 modules and about 100 skills,
  one canvas of everything is unreadable. Each module is a filter chip, and a
  module's own lanes come from its catalog rows. GDS has its own phases.
- **The install form (§5.1) is driven by the registry**, not by
  `marketplace.json`. The catalog entry lists the *bundled* release's modules so the
  dialog works before install. After an update, the Build Studio panel shows the
  active release's registry; a module new in that release appears there, unchecked.

### 10.2 Q4: the current release's model, nothing unreleased

Alex: implement it the way the **current release** expects it to work, and nothing
that is not released. v7 appears in this document only as the importer seam (§4.3).

What 6.12 expects:

- **One artifact set per project root**, under `planning_artifacts` /
  `implementation_artifacts`, configured once at install. Each workflow writes its own
  run folder: `prds/prd-<project>-<date>/`, `specs/spec-<slug>/`, and so on.
- **Epics and stories organise the work inside the project.** Their state lives in
  `sprint-status.yaml` (from `sprint_plan.py`) and `stories.yaml`.

The faithful BOS mapping:

- **A BMAD-bound BOS project is one BMAD project.** Build Studio reads BMAD's
  artifacts where BMAD writes them, and BOS never re-points BMAD's folders.
- **Phase rules are globs over BMAD's real outputs**, taken from the catalog.
- **Build Studio's unit list shows BMAD's own epics and stories** from
  `sprint-status.yaml`, not leaf folders. This replaces the `product-brief.md` leaf
  marker, which `tasks.md` already lists as blocking units started from `bmad-spec`.

This withdraws the earlier recommendation (point the artifact folders at the active
unit), which imitated an unreleased model.

*To settle in Clarify:* **`{project-root}` must be one BMAD project.** FR-026 made it
the store's repository, but a store holds many BOS Projects (037). The options are a
`{project-root}` (and `_bmad/`) per BMAD-bound BOS Project, which matches BMAD's "one
project, one root", or one `_bmad/` for the whole store repository, which matches
FR-026 as written.

### 10.3 Q5: modules are what the user sees

The user chooses **modules**, never skills. Skill counts in §10.1 are for us, the
designers. Every user-facing surface (install form, Modules & settings, the Map's
filter) speaks in modules, personas and workflows. How skills reach agents at all is
redesigned in §11.

---

## 11. Method skills are not library skills (proposal, 2026-11-21)

### 11.1 The problem, measured

- **The global library is mostly BMAD.** Every installed pack's skills are symlinked
  into BOS's one global library, `data/skills/`, by `seedPackBundledSkills`. Today
  **36 of its 65 skills are BMAD's**, and with all six modules (Q5) it would be well
  over 100. The built-in spec-kit pack's skills are *copied* there too.
- **They appear in Settings in two places:** in Settings → Skills, and in every
  agent's skill grid. There they can only be enabled one at a time, which is
  meaningless for a method whose skills only work together.
- **They reach agents that never asked.** An unset allow-list means *all*
  (`filterAllowed`, `capabilities.ts:13`). `developer`, `planner`, `researcher`
  and 10 more runnable agents have no (or an empty) `skills:` field, so their prompts index every
  BMAD skill. That bloats the prompt and invites mis-triggering ("write a PRD" →
  `bmad-prd` in a chat that has nothing to do with BMAD).
- **The allow-list is advisory.** `skill_list` / `skill_load`
  (`tools/server/skills.ts`) do not check it.
- **The method's own agent reaches it informally.** The Build Studio agent has
  `skills: [bos-domain, intent, ui-designer-craft]` and finds `bmad-driver` only
  because `methods_list` prints "skill_load this".
- **The underlying mismatch:** a method's skills are not capabilities of an *agent*.
  They belong to the *work*. They matter when, and only when, a run works in a
  project bound to that method. Upstream says the same in its own terms: BMAD's
  installer puts skills **into the project** (`.claude/skills`, `.agents/skills`),
  not into a user-global library.

### 11.2 Proposal: skills come from where the run is working

**A run's skills come from up to four sources, chosen by one function.** That function
is `selectRunSkills(agent, workContext, runKind)`, the counterpart of
`selectRunHooks` (057): one function, every run kind (chat, delegation, headless).

| Source | Holds | Reaches a run when | Listed in Settings? |
|---|---|---|---|
| **Library** (`data/skills/`) | The user's, the agents' and seeded general skills, and an item's general-purpose skills (OKF lookup, workflow-manager, …) | The agent's allow-list admits it, as today | Yes; this is all Settings lists |
| **Method** (the pack's active release, §4) | Every skill of the method's *selected modules* | The run's **work context** is bound to that method (store/project → `workflow` → method) | No. Build Studio → Methods shows it read-only, with customisation (§7) |
| **Project** (optional, later) | A registered repository's own `.agents/skills/` | The run works in that project (053) | No |
| **Run** (ephemeral) | Skills handed to one delegation or workflow node | That run only | No |

What changes:

1. **Method skills never enter `data/skills/`.** They are served from the active
   release root (or, for spec-kit, from the checkout's `seed/method-packs/`, the
   running version's own copy). No symlinks, no copies, nothing to reseed when a
   release activates. A migration removes the existing symlinks and spec-kit copies;
   a copy the user edited is kept as a library skill and named in the migration's
   report.
2. **A run carries a work context.** Today it carries none: Build Studio's selection
   reaches the agent only through tools. The conversation gains a work context
   `{store, project}` beside the active feature branch:
   - Build Studio sets it from its selection.
   - The agent can set it with `workspace_select`, which goes through the same code.
   - Delegations inherit it.

   From it BOS resolves binding → workflow → method → active release → selected
   modules.
3. **The prompt gets one method block, not N index lines:**
   ```
   ## Method: BMAD Method (release 6.12.4) — bound to user-specs/my-product
   Personas: Mary (analyst) · John (PM) · Sally (UX) · Winston (architect) · Amelia (dev)
   Start with bmad-help, which knows where this project stands. Load any of the
   method's workflows with skill_load; method_catalog lists them by phase.
   ```
   The catalog stays out of the prompt (it reaches ~100 workflows with all modules)
   and is a tool, `method_catalog`, fed from the release's `catalog.json` (§4.1).
4. **`skill_load`, `skill_read_file` and `run_command skill=` resolve method
   skills through `selectRunSkills`.** A method skill outside the run's work context
   does not exist for that run. For **library** skills the allow-list stays advisory
   for now (Alex, §11.5): it shapes the prompt index, and `skill_load` does not
   refuse.
5. **Settings → agents gets "Methods", one toggle per method, beside MCP servers and
   knowledge bases.** This is for an agent that should use a method *outside* a bound
   work context. Today that is exactly one: `gitlab-issue-agent`, which lists
   `spec-kit-driver` to triage issues into specs. `AGENT.md` gains `methods:
   [spec-kit]`; a migration converts any driver-skill entry into it. A toggled method
   still resolves its release and modules the same way; when no store is selected,
   the agent is told so instead of guessing one.

What this buys:

| | Before | After |
|---|---|---|
| Library | ~100 skills (all modules) in one flat list | Only the user's and general ones |
| Unset allow-list agents | Every BMAD skill in their prompt | None |
| Turning a method on | 36 separate skill toggles | Being in a project that uses it (or one toggle) |
| What an agent can load | Any skill in BOS | Exactly what its prompt says it has |
| Modules | A selection that cannot reach skills | The selected modules *are* the method library |
| An update | Re-seeding symlinks | A pointer move only |

### 11.3 Alternatives considered

- **Method as an agent.** The pack contributes a "BMAD" agent that the user picks.
  *Rejected:* the user must pick an agent per method, which duplicates Build Studio's
  agent. With personas now running as skills (Q2), the work context already says
  which method applies.
- **Skills as mounted files** (`/Methods/bmad/skills/…` read with `file_read`).
  *Rejected:* it loses skill tooling (`skill_read_file`, `run_command skill=` staging)
  and any gate. It is a second way to reach skill content.
- **Search-only discovery** (`skill_search`, no index, like `mcp_tool_search`).
  *Complementary, not a fix:* it shrinks prompts but keeps the Settings clutter and
  still lets any agent wander into BMAD. Worth doing for the library once it grows
  regardless.
- **Install the skills into each project, as upstream's installer does.** Faithful to
  BMAD's intent, but it produces N copies to keep in sync, which is the duplication
  the release store avoids. The work-context binding gives the same effect with one
  copy. The **Project** source (`.agents/skills/` in a registered repo) keeps the idea
  for repositories that ship their own skills.
- **Item-skill groups in Settings.** An item's general skills shown as one group with
  one toggle. A smaller UX improvement for library skills, independent of this; it
  can ride along.

### 11.4 Where it touches the rest of the design

- **§4.2 step 4 (activate)** no longer re-seeds skills. Activation is the pointer
  write only.
- **§5.2 "modules filter skills"** becomes true by construction: the method library
  *is* the selected modules.
- **§8.1–8.2:** the harness contract is the method block plus the driver.
  `bmad-help` (upstream's own entry point) is named first, as upstream intends.
- **Bos-core features:** `selectRunSkills` + gated skill tools, conversation work
  context, `methods:` agent capability, migration of `data/skills/`. These land in
  `user-specs`; the pack only declares its library root and entry skill.

### 11.5 Decisions (Alex, 2026-11-21)

| # | Question | Decision |
|---|---|---|
| S1 | What an agent with no skill allow-list gets | **None.** "No allow-list means all" becomes "means none" |
| S2 | Should `skill_load` enforce the allow-list for library skills? | **Not for now.** It stays advisory; method skills are scoped by work context regardless (§11.2) |
| S3 | A work context per conversation, set by Build Studio's selection and by the agent | **Yes** |
| S4 | An item's skills as one toggleable group | **Yes, in this work** |

#### S1: unset means none

What it changes:

- **`buildSkillsIndexBlock`.** An unset or empty skill allow-list yields no skills
  index. This is already what ephemeral agents do (`runner.ts:277`); the two become
  consistent.
- **Delegations.** A delegate inherits its parent's list, so an unset parent now
  passes on none (`delegate-common.ts:144`).
- **The Settings grid.** `SkillsGrid.tsx` stops rendering an empty list as "all
  checked".

  > **Bug fixed along the way:** today, unchecking an agent's last skill saves `[]`,
  > which *means* all, so the grid cannot express "no skills" at all and snaps back to
  > everything checked (`SkillsGrid.tsx:8-31`). Under the new rule `[]` and unset both
  > mean none. That is one rule with no special case. Reproduction test first.
- **Superseded by §12:** the rule is not flipped for skills alone. It becomes the
  one rule for every allow-list.
- **The flip loses capabilities, and says so.** 13 runnable agents have no `skills:` field
  today. Decided (Alex): they **start empty**. The migration writes nothing into
  them and reports, per agent, every skill it lost (§12.3).
- **Seeded agents** (`seed/agents/`) declare their skills explicitly, so a fresh
  install never depends on the old rule.

#### S4: item skills as groups

- **One toggle per item in the grid.** In an agent's skill grid, library skills whose
  `sourceItemId` is set (already derived per read, `skills/store.ts`) are shown under
  their item: "OKF Knowledge Base (3)", "Workflows (1)", … with **one toggle**.
  Expanding a group lists its members read-only, so you can see what you get.
- **In `AGENT.md`** the group is one entry, `skills: [item:okf-knowledge-base]`. It
  means *all of that item's skills, including ones a later version adds*. That is the
  same "the selection is the module, not its contents" idea as methods.
- **Individual skills stay possible.** An individual id still works, for an agent
  that needs one skill of an item. The grid shows the group as partially selected and
  offers "use the whole group".
- **Resolved in one place.** `item:<id>` entries are resolved where the allow-list is
  read, in the function behind `buildSkillsIndexBlock`, not by each caller.
- **Settings → Skills** groups the same way, which removes the flat list's
  item-sourced clutter.
- **Method packs never appear here.** They are not library skills (§11.2); their
  agent-level switch is the `methods:` toggle.

---

## 12. One allow-list rule (Alex, 2026-11-21)

> "MCP servers and tools should follow the same rule — unset means none. One rule to
> rule them all."

This is independent of BMAD and can ship **first**. Slice 0 in §9's order: it is
small, it changes what every agent sees, and §11 builds on it.

### 12.1 Today: four rules

| Field | Unset / empty means | Where |
|---|---|---|
| `tools` | none | `emptyReading`, `agent-permissions.ts:55` |
| `deferredTools` | none | same |
| `mcp` | **all** for BOS's own agents, **none** for an item's agent (062/068 C-5) | `emptyReading` + `mcpListPermits` (`:88`), used by the gateway (`mcp/gateway.ts:130`), the prompt (`instructions.ts:51`) and `McpGrid.tsx:24` |
| `skills` | **all** | `filterAllowed` (`capabilities.ts:13`), `SkillsGrid.tsx` |
| `kbs` | all | `filterAllowed`; dead, see §12.4 |

### 12.2 After: one rule

**An allow-list permits exactly what it names. Unset and empty both mean none,** for
every field and every agent (BOS's own and items' alike).

- `emptyReading` and the `itemAgent` branch are **deleted**, not set to "none":
  - `means` and `yours` read the list literally;
  - `mcpListPermits` becomes plain membership;
  - `capabilities.ts`'s `isAllowed` / `filterAllowed` become plain membership.
- The grids (`SkillsGrid`, `McpGrid`) lose their "implicit all" state. An empty list
  renders as nothing checked, and unchecking the last entry is finally expressible
  (today `[]` snaps back to "all"). This fixes the bug in §11.5.
- **Delegation** inherits the parent's lists literally (`delegate-common.ts:144`,
  `delegation-gate.ts:93-113`). An unset parent passes on none, which is already what
  an ephemeral agent's own empty list does (`runner.ts:277`).
- **The file header changes.** `capabilities.ts` states "UNSET or EMPTY means all" as
  *the invariant everywhere*, and that sentence becomes the new rule.
- **The docs change.**
  - `docs/dev/assistant/sub-agents-and-delegation.md` and the agent-settings usage
    page state the one rule.
  - `AGENTS.md` and `design-heuristics.md` get it as a heuristic: *"an allow-list
    names what it permits; nothing named is nothing permitted"*.
- **The tests change.** The tests asserting "empty ⇒ all" are rewritten to assert the
  new contract, through the paths the product uses: the prompt composer, the MCP
  gateway's call refusal, and the Settings route round-trip. They are not deleted.

### 12.3 Start empty; the loss is on record, locally (Clarified 2026-11-21)

- **No migration ships.** Alex: *"Just here locally so that I know what to fix later."*
  No agent file is rewritten, and no BOS code computes or announces a loss.
- **The record is one file:** `data/logs/072-one-allowlist-rule-loss-report.md` on
  the development box, produced once on 2026-11-21. It shows:
  - 13 agents lose skills (all 65; 38 of those are method-pack skills, which leave the
    library anyway);
  - 7 BOS agents lose MCP servers (`police-local`, `comfy-ui`); item agents' empty
    MCP lists already meant none;
  - no `kbs` anywhere;
  - `default_agent` is excluded, being the shared prompt template that never runs.
- **`backfillLegacyAllowlists`**, the last code that writes "every tool" into an agent,
  is deleted. `createSubAgent` keeps writing the full tool list explicitly for a new
  agent; a new agent's skills and MCP start empty.
- **Seeded agents** whose behaviour needs a skill or a server declare it explicitly,
  enforced by a test over `seed/agents/`.

### 12.4 Knowledge bases: removed

The capability is already dead:

- `kb-catalog.ts` reads the `knowledge-base` item, which is not installed
  (`okf-knowledge-base` is a different item with skills and agents of its own and is
  **unaffected**), so every agent's KB list resolves to nothing.
- Its Settings picker is gone.

Removed, in the same change:

- `src/lib/agent/kb-catalog.ts`
- `buildKbIndexBlock` and its use in `composeInstructions` and `delegation-gate.ts`
- `kbs` from:
  - `PERMISSION_FIELDS` and `PermissionLists`
  - the `Agent` type and the `AGENT.md` parser (`subagents/store.ts:154,181,595`)
  - `settings-view.ts`
  - the Settings `types.ts` catalog
  - `delegate-common.ts`
- the docs pages that describe it (`api-reference.md`, `sub-agents-and-delegation.md`,
  `repository-and-data-layout.md`, `item-plugins.md` where they mention KBs)
- the spec: `038-knowledge-base` lives in the item's own spec facet
  (`bos-marketplace/items/knowledge-base/spec/`). Its BOS-side requirements (the
  agent `kbs` field, the prompt block, the Settings picker) are marked **withdrawn**
  there, so a later redesign starts from a clear record rather than a half-live one.
  The item itself is not installed and is not deleted

An `AGENT.md` or overlay that still carries `kbs` loads as if it were absent. None of the 22
agents declares it today. Reinstating KBs later means a new design, not a revert of this one.
