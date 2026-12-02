# Method packs, vanilla and BOS flavor — starting with the bundled spec-kit pack

**Date:** 2026-11-27 · **Branch:** `bos/spec-kit-pack` · **Status:** direction decided (§10); spec-kit details open (§11)

Same process as BMAD (`2026-11-21-bmad-pack-redesign.md`) and OpenSpec (`2026-11-22-openspec-pack-redesign.md`):
analyse upstream and the pack, list the defects, decide, then spec → implement test-first.

Sources:
- upstream: `github/spec-kit` cloned in `/tmp/speckit-research/spec-kit` (RAM, lost on reboot);
- our pack: `seed/method-packs/spec-kit/` and the BOS code that special-cases it.

Facts marked ✔ were re-checked by hand.

## 1. Upstream spec-kit today

- **Version.** ✔ v1.4.5 (2026-11-25, `6ba8bee`), on PyPI as `specify-cli` 1.4.5. ✔ MIT.
  - It releases several times a week: 164 tags in a year.
- **Core commands.** ✔ Nine: constitution, specify, clarify, plan, checklist, tasks, analyze, implement, converge.
  - `taskstoissues` left core in v1.3.0; it is now in the opt-in `github` extension.
- **Order.** constitution → specify → clarify → plan → checklist → tasks → analyze → implement → converge.
  - Only specify is required before plan. clarify, checklist and analyze are optional gates.
  - Implement and converge repeat until converge reports "Converged".
- **What each command writes:**
  - `specs/NNN-slug/` gets `spec.md`, `checklists/requirements.md`, `plan.md`, `research.md`, `data-model.md`,
    `contracts/`, `quickstart.md`, `checklists/<domain>.md` and `tasks.md`.
  - converge appends a `## Phase N: Convergence` section to `tasks.md`.
  - The project's constitution is `.specify/memory/constitution.md`, one per project.
- **The project's `.specify/` folder** holds:
  - `memory/`, `templates/` and `templates/overrides/`;
  - `scripts/{bash,powershell,python}/`;
  - `feature.json`, the active feature (since v0.5.1);
  - `extensions/`, `presets/` and `workflows/`.
- **Scripts.** Commands call `check-prerequisites`, `setup-plan`, `setup-tasks` and `resolve-template`. They need
  bash, or Python for extensions and presets. ✔ No core script calls git. ✔ No core command calls
  `create-new-feature` any more: the agent makes the feature folder itself, next number after the highest
  `specs/NNN-`.
- **Delivery.**
  - `specify init --integration <agent>` renders the command templates per agent: as skills
    (`speckit-<cmd>/SKILL.md`, agentskills.io format) for Claude, Copilot, Codex and others, or as command files.
  - Placeholders are substituted at that point: `{SCRIPT}`, `$ARGUMENTS`, `__SPECKIT_COMMAND_X__`, and the paths
    to `.specify/`.
  - ✔ No release assets since v0.4.5, and no standalone binary. The content is in the git tag; the CLI is Python.
- **Customisation.**
  - Template resolution: overrides → presets → extensions → core.
  - Presets compose by replace, prepend, append or wrap. Two are bundled; there are 44 community presets.
  - Extensions add commands, config and hooks (`before_/after_<command>`). Five are bundled: `git`,
    `agent-context`, `bug`, `assess` and `github`. There are 205 community ones.
  - Workflows are YAML with gates.
- **Selectable parts.** There is no single profile. Selection is spread across optional gates, extensions,
  presets and bundles.
- **Branches.** These belong to the opt-in `git` extension (`before_specify` creates the branch). Core is git-free.

## 2. Our bundled pack today

- **Origin.** Vendored from upstream **v0.11.3–v0.11.10 (June 2026)**: about 70 releases behind.
  - The extension-hook sections were stripped and paths rewritten to `/Methods/spec-kit/templates`.
  - `specify` is rewritten for BOS's numbering, and `clarify` for the grill-me skill.
  - `plan` still has the agent-context step that upstream dropped.
- **Phases.** 12: constitution, specify, clarify, **ui-design, design, review**, plan, tasks, analyze, implement,
  converge, **test**. The four in bold are BOS's own.
- **How it runs.** A BOS driver skill (`spec-kit-driver`) and four BOS agents: architect, architect-reviewer,
  devil-s-advocate and ui-designer.
  - Nothing runs spec-kit's scripts or CLI, and the pack ships no scripts.
- **Not a marketplace item.**
  - It is registered at boot (`builtin-pack.ts`) and repaired on every resolution (`ensureBuiltinMethod`).
  - It is never installed, so it has no validation, overlay mount or method source.
  - So it has none of 074–087: Updates, CLI, runtime, modules, Setup, Map, inside view, customise or per-home
    workflows.

## 3. Defects (verified ✔, or with file:line from the investigation)

| # | Defect |
|---|---|
| D1 | ✔ **review can never be done.** Nothing writes `review.md`; architect-reviewer is read-only and returns a reply. Every unit with a spec shows review pending for ever. |
| D2 | **The constitution step cannot be completed.** It writes `/Specs/bos-system-specs/.specify/memory/constitution.md`, which is read-only. ✔ `SEED_BUNDLE` (`seed/spec-store`) does not exist, so a system store not cloned from a remote stays empty, and constitution is pending for every unit everywhere. |
| D3 | **converge** writes `discrepancies.md` into the read-only system store (the driver), or only appends to `tasks.md` (upstream). Its done rule reads `discrepancies.md`, which nothing can write. |
| D4 | **design is required,** yet the driver says to skip it for small features. Skipped units stay pending. |
| D5 | **Command prompts call scripts that do not exist** (`{SCRIPT}`), contain unfilled `__SPECKIT_COMMAND_*__`, `$ARGUMENTS` and `{ARGS}`, and point at "Pre-Execution Checks" sections that were removed. This collides with the build-studio agent's "a script is missing → say so and stop". |
| D6 | ✔ **The driver reads prompts from the read-only pack mount**, so a user's prompt edit in the overlay (`data/method-packs/spec-kit/`) is never seen by the agent running the step. A fork's driver also reads the base pack's prompts. |
| D7 | **`bos-system-specs` is not pinned to spec-kit**, although the code and docs say it is. It resolves through the global default, so making BMAD the default turns BOS's own specs into BMAD. |
| D8 | ✔ **clarify and devil-s-advocate require the `grill-me` skill,** which BOS does not ship. devil-s-advocate also lists 7 tools that do not exist. |
| D9 | **The driver contradicts itself:** where bos-core specs go, numbering per store versus per Project, a reference that lives in another skill, 9 steps for 12 phases, and no target for registered repositories. |
| D10 | ✔ **Swallowed errors:** `constitution.ts` ×4, `preflight.ts` ×4, `seed.ts` ×3 (`.catch(() => "")` / `[]` / `{}`). |
| D11 | **Stale text:** "only spec-kit and OpenSpec have no source" (OpenSpec now has one); phase counts of 9/11/three-of-twelve; `preflightMethodUpgrade` has no caller although the docs say upgrades are checked; the overlay mount docs; `nextFeatureId` "in use"; `seed.ts` says both stores mount writable. |
| D12 | **The driver's library copy.** `data/skills/spec-kit-driver` is kept as an edited library skill because its hash differs (073 cleanup). |

## 4. What spec-kit can reuse from BMAD and OpenSpec

- **Updates (074).**
  - A method source whose `stage` lays out the tag's commands, templates and scripts, plus BOS's adapter.
  - Spec-kit has no release assets, so it stages from the git tag (`fetch.githubTag`), as BMAD does.
  - A bundled pack needs a core-registered source; today only item plugins register one.
- **Project runtime (079/083).** `.specify/` per home: `memory/constitution.md`, `scripts/`, `templates/`, with
  marker `memory/constitution.md` and `preserve` for the constitution and overrides.
- **Skills, as for OpenSpec (082).**
  - Upstream's own commands, rendered as skills `speckit-<cmd>` the way `specify init --integration … --skills`
    renders them, with the placeholders filled for BOS.
  - Plus a thin adapter skill, `speckit-bos`.
- **Modules (075).** The upstream extensions as checkboxes, plus BOS's own additions as one module.
- **Map, inside view, customise (076–078).** Possible, but there is little to draw: one command per phase and no
  personas.

## 5. Where it runs — the hard part

Upstream assumes one project root holding `.specify/` and `specs/NNN-slug/`. In BOS:

| Home | Today | Fits upstream? |
|---|---|---|
| registered repo (`storeRoot: "specs"`) | units at `<repo>/specs/NNN/` | **Yes.** `.specify/` at the repository root. |
| `user-specs` Project | units at `user-specs/<project>/NNN/` | **No `specs/` level.** Either `.specify/` + `specs/` inside each Project (a data migration), or BOS fills the scripts' role. |
| marketplace app | one spec in `items/<id>/spec/` | **No.** Upstream is many features per project. As for OpenSpec (087), an app could keep `specs/NNN/` + `.specify/` — but most existing apps are one-spec spec-kit items. |
| `bos-system-specs` | read-only, BOS's own | Read-only: no runtime, no scripts. |

## 6. Options

- **A. Faithful.** Upstream v1.4.5 commands as skills, its scripts in a `.specify/` runtime per home, run in the
  sandbox, constitution per home. Updates from the tag.
  - Repositories fit as they are.
  - `user-specs` Projects and apps need a layout change (`specs/` level) and a data migration.
- **B. Faithful prompts, BOS does the scripts' job.**
  - Upstream v1.4.5 commands as skills, with the `{SCRIPT}` steps rendered to BOS instructions (paths, the active
    feature, prerequisites).
  - Constitution per home: a `user-specs` Project's governed by BOS's own; a repository's or app's its own.
  - Updates from the tag, with the render repeated on each release. No layout change and no migration.
- **C. Refresh only.** Port the upstream changes since v0.11.10 into the current pack and fix D1–D12. No
  Updates, runtime or skills.

**Recommendation: B, plus A's runtime for registered repositories, where the layout already fits** — the CLI's
and scripts' own home.

## 7. BOS's own phases (ui-design, design, review, test)

- Upstream's answer to "BOS wants extra steps" is an **extension**: commands plus `before_/after_` hooks.
- Recommendation: make them one BOS extension module, with the same steps as today:
  - `ui-design` stays optional;
  - `design` becomes optional (D4);
  - `review` is written by the reviewer (D1);
  - `test` keeps `buildstudio_run_tests`.
- The module is on by default, can be turned off, and appears on the Map as its own module.

## 8. Slices (after the decisions)

| Slice | What |
|---|---|
| 088 | Defects D1–D12, test-first (D7 and D10 first) |
| 089 | Upstream v1.4.5 content: commands as skills + adapter; BOS's steps as an extension module; Updates from the tag (core-registered source for the bundled pack) |
| 090 | Runtime and constitution per home (`.specify/`), scripts in the sandbox where the layout fits; Setup for the constitution |
| 091 | Map/inside view if wanted; docs |

## 9. Decisions for Alex

1. **Target upstream v1.4.5**, and follow its releases through Updates, as for BMAD and OpenSpec?
2. **Depth:** option A, B (recommended, plus A's runtime for repositories) or C?
3. **Skills:** replace the BOS driver with upstream's own commands as skills plus a thin `speckit-bos` adapter, as
   for OpenSpec?
4. **Constitution:** one per home (upstream). A `user-specs` Project is governed by BOS's own constitution; a
   repository or an app has its own, written by the constitution step. Or keep the single BOS-wide one?
5. **BOS's own phases** (ui-design, design, review, test): keep them as a BOS extension module (recommended),
   drop them, or keep them as they are?
6. **Optional parts:** offer upstream's bundled extensions (`git`, `github`/taskstoissues, `bug`, `assess`,
   `agent-context`) as modules, as BMAD's modules and OpenSpec's profile are?
7. **Apps:** keep spec-kit apps as one spec (today), or offer upstream's many-features layout (`specs/NNN/`) for
   new apps, as 087 did for OpenSpec?
8. **Defects D1–D12:** fix them all, test-first?

## 10. Decided (Alex, 2026-11-27): every pack has a vanilla workflow and a BOS flavor

Every method pack serves two purposes:

1. **Develop things that run in BOS** (BOS features and apps). This is the **BOS flavor**.
2. **Develop any software** (built in BOS, used elsewhere). This is the **vanilla** workflow, which must work out of
   the box as the framework ships.

**How the flavor is built.**
- **A layer, not a fork.** Each flavor uses its framework's own extension mechanism, so vanilla keeps taking
  upstream updates:
  - spec-kit: an **extension** (commands and `before_/after_` hooks);
  - BMAD: its **override files** (078);
  - OpenSpec: a pack-shipped **schema** (`bos-driven`) plus `config.yaml` context and rules.
- **A named workflow in each pack:** `spec-kit:bos`, `bmad:bos`, `openspec:bos`. Bindings already take named
  workflows.
- **Vanilla means untouched.** Our current changes to spec-kit leave vanilla for its flavor:
  - the grill-me clarify;
  - the "App Target" line in the spec template;
  - the four agents.

  Vanilla keeps only a thin adapter: where files live in BOS, and which tools to use.

**Which flavor applies: chosen by where the work lands.**
- BOS core (`user-specs`) and marketplace apps run in BOS, so they get the BOS flavor.
- Registered repositories are used elsewhere, so they get vanilla.
- Either can be switched per project with the method picker, and the badge shows which is in force.

**One shared BOS layer, in BOS core.** It is used by all three flavors and holds:

- **Skills,** one per role and framework-neutral: `bos-architecture`, `bos-architecture-review`,
  `bos-ui-design`.
  - They are built from today's agent prompts, AGENTS.md, `design-heuristics.md` and the style guide.
  - They say what to check and how, never which framework file to read.
  - This is the one definition of "BOS-correct".
  - It is where BOS's principles go that its constitution lacks today: SOLID, TDD, no workarounds.
- **Thin agents:** Architect, Architect Reviewer, UI Designer and Devil's Advocate.
  - Each is a persona with its tools, and loads its skill.
  - They move out of the spec-kit pack with the same names.
  - Their tool lists are cleaned up; devil's-advocate names 7 tools that do not exist.
- **`grill-me`,** which the flavor's clarify step and devil's-advocate need, and which BOS does not ship today (D8).
- **App Target,** a BOS-flavor requirement in every framework, which BOS checks against where the work lands:
  - spec-kit's spec template;
  - OpenSpec's proposal template;
  - a BMAD standing fact.

**Skill plus agent, writing artifacts.** Decided because the main conversation must not bloat (compaction).
- **The artifact is the deliverable; the reply is a receipt.** An agent writes its file and returns a few lines:
  what it wrote, where, a verdict, open questions.
- **Whoever delegates says which files hold the requirements and where to write.** The agents hard-code no
  framework file names.
- **The reviewer writes `review.md`,** which fixes D1. A step is done when its artifact exists.

**Wiring per flavor:**

| Flavor | Requirements read from | BOS roles |
|---|---|---|
| spec-kit BOS | `spec.md` | Extension steps delegate: UI Designer → `mockup.html`, Architect → `design.md`, Reviewer → `review.md`. |
| OpenSpec BOS | `proposal.md` + the change's delta specs | `bos-driven` schema artifacts `ui-mockup`, `design` (OpenSpec's own), `review`; each instruction delegates to its agent. |
| BMAD BOS | the PRD / epics | BMAD's architecture and UX workflows delegate their BOS part to the Architect and UI Designer, which write files BMAD's artifacts reference (option (a), proposed). The Reviewer joins BMAD's sub-agent review layers. |

## 11. Still open

From §9 (spec-kit's vanilla workflow):

- **Q1:** target v1.4.5 and follow upstream through Updates.
- **Q2:** depth. With BOS work on the flavor, vanilla can follow upstream closely: upstream's scripts in a
  `.specify/` runtime where the layout fits (registered repositories).
- **Q3:** upstream's own commands as skills plus a thin adapter.
- **Q6:** upstream's bundled extensions as modules.
- **Q7:** many features per app for new spec-kit apps.
- **Q8:** fix D1–D12.

Settled by §10: Q4 (constitution: the BOS flavor uses BOS's own; vanilla has one per project) and Q5 (BOS's phases
become the flavor).

New:

- **Q9 (BMAD):** for its design steps, delegate to the BOS agents (a), or load the BOS skills into BMAD's own
  personas (b, which bloats the conversation)?
- **Q10 (order):** shared BOS layer → spec-kit (vanilla + flavor) → OpenSpec flavor → BMAD flavor?

## 12. Decided (Alex, 2026-11-27): units, apps, and flow-back

From upstream's guides: `docs/how-to/{persisting-specs,evolving-specs,monorepo,spec-of-specs}.md` at v1.4.5.

- **A spec is a feature, a unit of work.** Each `/speckit.specify` creates `specs/NNN-feature/`. A feature too large
  for one cycle becomes a **spec of specs**: a `roadmap.md` of independent sub-features, each specified on its own.
- **An app is a spec-kit project with many features.**
  - The app has `items/<id>/.specify/` and `items/<id>/specs/NNN-…/`, the same shape 087 gave OpenSpec apps.
  - Each existing spec-kit app's single spec migrates from `spec/` to `specs/001-<app>/`, by one migration under
    `tools/migrate/`.
  - A BOS Project in `user-specs` already is such a project: its own numbered features.
- **BOS flavor only:** the specs on `main` are the single truth, using upstream's *flow-back* model. Vanilla leaves
  the model to the project, as upstream intends.
  - **The goal:** throw away the code, implement the specs again, and get the same product, within reason.
  - **Flow-back happens on the feature branch,** so `main` only receives code whose specs are true:
    1. **A change of intent,** before code: revise the owning spec first, then plan, tasks, implement.
    2. **A discovery during implementation:** the implementer stops and surfaces it. Once agreed, it goes into
       spec, plan and tasks at once, never as quiet divergence.
    3. **Reconcile**, in both directions:
       - code against spec is `converge`, which upstream already has;
       - spec against code is BOS's addition: does the branch's diff do anything no spec describes, or that a spec
         now contradicts?

       The Architect Reviewer writes `reconcile.md`.
    4. **When it runs (decided, replacing an earlier draft):**
       - **Building a preview reconciles.** When BOS asks the Supervisor to build a preview of a BOS-flavor branch,
         it starts the reconciliation as a background run **on base**, in parallel with the build. It reads the
         branch's changes and specs, not the build output.
         - The Supervisor only builds and serves; it runs no agents.
         - The preview's own data copy is discarded on promote, so nothing may run inside it.
         - The version bar shows the result next to the preview: ✓ reconciled / N spec updates (reviewable) /
           N questions / N code findings.
         - Code findings still allow previewing, but hold Promote.
       - **It applies on its own only what is already agreed.** A spec update is applied automatically only when the
         behaviour traces to a decision already agreed on the branch. Everything else is a question for the user,
         and Promote waits for the answer.
         - "Update the spec" needs no rebuild.
         - "That's a defect" means a code fix: **Fix and rebuild** for a BOS change (it stops the preview, opens the
           branch's conversation on base with the findings, rebuilds, and so reconciles again), or **Fix** for an
           app-only change (fixed from base while the user stays in the preview; the preview reads the same branch
           copy of the marketplace).
       - **Promote reconciles, then merges, as one job,** whenever anything changed since the last reconciliation
         (an app fix or a spec edit while previewing).
         - It shows progress, and stops only when reconciliation needs the user — and then **before merging
           anything**.
         - Promote already takes minutes for the base rebuild.
         - For BOS changes the stale case is rare: BOS code cannot change while previewing, and stopping to fix
           means a rebuild, which reconciles.
       - **Applies to BOS-flavor branches only:** BOS core, built-in apps, marketplace apps. Registered repositories
         have no preview or Promote, and vanilla chooses its own model.
       - **To verify in the spec:** a built app's build step (`app_build`) writes into the same branch copy of its
         marketplace that the preview reads.
  - Upstream core has no reconcile command. Community extensions do this job (`intent`, `ci-guard`, `archive`,
    `canon`), so adding it as an extension step is the spec-kit way.

**Confirmed (Alex, 2026-11-27):**

- **One owning spec per behaviour.** New behaviour gets a new feature; changed behaviour is edited into the spec of
  the feature that owns it, not restated in a new one. Git keeps the history.
- **What is truth:** `spec.md` (what), plus the plan's decisions, data model and contracts (how). `tasks.md` is a
  work record, re-derived when a spec changes.
- **Defects versus intent changes,** as upstream distinguishes them: a defect leaves the spec unchanged (optionally
  adding the missed scenario as an acceptance criterion); an intent change edits the spec.

Q7 is decided in §13, and Q1–Q3 in §14.

## 13. Decided (Alex, 2026-11-27): BMAD's design steps (Q7), and two cross-pack rules

**Guiding rule: as vanilla as possible, customised only through each framework's own mechanisms.** A sub-agent that
writes an artifact is preferred when two options are otherwise equal; it is not a hard requirement.

- **The request's wording picks fast path or coaching, in all three methods.**
  - "Go ahead and propose a user story" means fast path, drafted with `[ASSUMPTION]` tags.
  - "Let's work out the architecture" means coaching.
  - Ask only when the wording is unclear.
  - BMAD already leans this way: its architect says "default to Coaching unless the user asks for speed", but its
    PRD step always offers the choice.
  - Done without editing BMAD: one standing instruction through BMAD's customisation layer, plus one line in BOS's
    adapter skill for each method.
- **The UI Designer is generic: it follows the project's own design system.** Only *which* design system is
  BOS-specific.
  - The shared skill says: mockups follow the project's design system, as offline HTML with real content.
  - The BOS flavor supplies "the design system is BOS's style guide", through each framework's own slot:
    - BMAD: the UX workflow's inputs, or its named UI system, which `DESIGN.md` inherits from (BMAD follows Google's
      design.md format; `DESIGN.md` inherits from a named UI system);
    - OpenSpec: `config.yaml` context;
    - spec-kit: the constitution, plus the UI Designer step's input.
  - A vanilla project with its own style guide uses the same slots and gets the same behaviour.
- **BMAD BOS flavor, using only BMAD's own customisation keys:**
  - **UX.**
    - BMAD's own workflow; its `DESIGN.md` inherits BOS's style guide (input or named UI system).
    - Mockups come from **BMAD's own key-screen creative tool**. BMAD already runs creative tools as sub-agents
      that write the file and return "ONLY a compact summary" (`bmad-ux/references/creative-tools.md`), so it is
      both vanilla and a sub-agent.
    - A BOS UI review is added to `finalize_reviewers`.
  - **Architecture.**
    - BMAD's own workflow, with `persistent_facts: skill:bos-architecture`.
    - The BOS Architect Reviewer is added to `finalize_reviewers`; it runs as a sub-agent and writes its review
      file.
  - **Retired:** `bmad-bos-architecture`, `bmad-bos-ux` and `bmad-bos-stories`, BOS copies inside the pack. The
    knowledge lives once, in the shared skills.
  - **Where the settings live:** the project's `_bmad/custom/<skill>.toml` (BMAD's team layer).
    - It holds only pointers to the shared BOS skills.
    - BOS keeps its entries present on each refresh and never touches the user's own additions.
    - BMAD's shipped files are untouched, so vanilla stays as BMAD ships it.
  - **Flow-back:** a behaviour's owning artifact is the PRD, the architecture spine or the UX spec.
    `bmad-correct-course` remains BMAD's way to change intent mid-sprint. Reconciliation (§12) applies as for every
    BOS flavor.

## 14. Decided (Alex, 2026-11-27): spec-kit's vanilla workflow (Q1–Q3, Q6, Q8, Q10)

- **Q1: target upstream v1.4.5** (`6ba8bee`, 2026-11-25), and follow its releases through Updates, as BMAD and
  OpenSpec do.
  - Content is staged from the git tag; there are no release assets.
  - The bundled pack needs a core-registered method source.
- **Q2: vanilla as upstream ships it.** Upstream's own scripts run in a `.specify/` runtime per home wherever the
  layout already fits, which is registered repositories. BOS work no longer depends on vanilla; it uses the BOS
  flavor.
- **Q3: upstream's commands as skills** (`speckit-<cmd>`), rendered the way `specify init --integration … --skills`
  renders them, with placeholders filled for BOS, plus a thin `speckit-bos` adapter. The BOS driver
  (`spec-kit-driver`) is retired.
- **Q6: upstream's bundled extensions as modules:** `git`, `github` (taskstoissues), `bug`, `assess`,
  `agent-context`.
- **Q8: fix D1–D12, test-first.**
- **Q10: order:** the shared BOS layer → spec-kit (vanilla and BOS flavor) → the OpenSpec BOS flavor → the BMAD BOS
  flavor.

## 15. Principle (Alex, 2026-11-27): the Build Studio agent drives every method

Upstream frameworks deliver themselves as slash commands and scripts for IDE agents. That is their delivery, not
BOS's model. In BOS the user talks to the Build Studio agent, and the agent drives the process. This holds for every
method and both flavors.

- **Commands become the agent's skills, never something the user types.**
  - Each command is rendered as a skill: `speckit-<cmd>`, OpenSpec's `openspec-*`, BMAD's own.
  - The agent loads the right one from what the user says. Methods reach it through the work context (073).
- **Scripts and CLIs are the agent's tools,** run in its `run_command` sandbox: spec-kit's helper scripts,
  OpenSpec's `openspec`, BMAD's `uv` scripts. Where a layout doesn't fit the scripts, the adapter tells the agent
  how to do their job itself.
- **Each method's adapter skill is the agent's map:** `speckit-bos`, `openspec-bos`, and BMAD's driver. It covers:
  - which skill fits which kind of request;
  - where files live in BOS;
  - when to hand work to the BOS role agents (§10);
  - that the request's wording picks fast path or coaching (§13).
- **Command-shaped text is translated.** Upstream's instructions say things like "Next: run `/speckit.plan`" and
  carry hand-off buttons.
  - When a release is rendered, command references become skill names.
  - The adapter tells the agent to offer next steps in plain words ("Shall I plan it?"), and **never to ask the
    user to type a command**.
- **What the user sees is Build Studio:** the phase strip, the artifacts in the tree, and the version bar
  (reconciliation, Promote).
- **The main Assistant can drive a method the same way,** through the same work-context mechanism. The Build Studio
  agent is the home for it.

## 16. Decided (Alex, 2026-11-27): migrating BOS's own specs to the new structure

**The two stores.** `user-specs` is the master copy of BOS's specs (GitLab), changed on `bos/*` branches.
`bos-system-specs` is the released copy (GitHub), updated only at a release. That is not drift. The migration happens
in `user-specs` and reaches `bos-system-specs` with the next release.
- Releasing the specs belongs in AGENTS.md's release procedure, beside `claude` → `main`.
- Known limit: a non-maintainer's changes cannot edit BOS's owning specs (read-only for them); theirs would refine
  them in their own `user-specs`. Not designed for now; BOS has one user.

**The goal.** The earlier migration created a folder per feature. This one finds the **right units**: split, merge
and move features so that each spec owns one coherent capability. That is what makes "one owning spec per behaviour"
(§12) workable.
- Example (`app-infrastructure`): capabilities (002, 040, 057, 062, 065, 068, 069) mixed with delivery batches (055
  defects, 067 "what items need for role-play R4") whose content belongs in the capabilities they changed. 069 may
  belong with the desktop shell.

**Shape:**
1. **One structure proposal for the whole store** (`structure.md`, written by the reviewer agent).
   - It gives the target capabilities per Project, and for each existing feature: keep, split, merge, move, or
     history-only (a delivery batch, migration or defect sweep).
   - It covers every Project at once, because splits and moves cross Project boundaries.
   - Alex approves it once. There is no pilot: nothing is rebuilt.
2. **Consolidation, one Project at a time,** each reviewed as one batch.
   - Each owning spec is written as how BOS works **today**, from the features, their amendments and supersessions,
     and checked against the current code. Where spec and code disagree, the user is asked which is wrong.
   - What carries over: the spec plus the plan's decisions, data model and contracts. Old `tasks.md` files do not.
   - **The old features are removed.** Each owning spec carries an **Absorbs** line (for example "Absorbs: 057, 055
     (hook pipeline), 067 (item needs)"), so the roughly 2,170 citations of spec numbers in code, tests and docs (424
     source files) still lead somewhere through a search; git keeps the originals. No code comment is rewritten.
3. **Statuses go.** The "Draft" statuses are wrong: everything is built, and the migration confirms it against the
   code. An owning spec on `main` describes `main` and needs no status; work in progress lives on its branch.

**`discrepancies.md` is removed.** It was Alex's file, not upstream's, but BOS's spec-kit pack wired it in:
- the `discrepancies` descriptor field, read from both stores by the pipeline;
- converge's done rule (D3);
- the driver's and Architect's prompts.

Reconciliation replaces its purpose. So: drop the field and its readers, give converge upstream's meaning (it appends
tasks), update the prompts and docs, and delete the file once its entries are folded into owning specs during
consolidation.

**Timing (this supersedes §11's Q10):**
1. the shared BOS layer;
2. the spec-kit BOS flavor, with reconciliation **reporting but not yet holding Promote**;
3. this migration;
4. the Promote gate switched on for everything (no per-Project "baselined" mark needed);
5. the OpenSpec and BMAD BOS flavors, which can run in parallel with step 3.

## 17. Progress

- **Step 1, the shared BOS layer: done, spec 089.**
  - Core Architect, Architect Reviewer and UI Designer, each with a method-neutral skill; they write an artifact
    and reply with a receipt.
  - `grill-me` is bundled.
  - The Devil's Advocate is retired (Alex).
  - App Target is checked against the unit's store and branch.
- **Step 2 is split into three slices (Alex, 2026-11-28).**
  1. **Vanilla spec-kit v1.4.5: done, spec 090.**
     - The BOS flavor is a descriptor of its own, **`spec-kit-bos`**: a named workflow cannot carry its own phases.
       So the `spec-kit:bos` of §10 is spelled `spec-kit-bos`.
     - A bare `spec-kit` binding resolves to the flavor by where the work lands.
     - Vanilla uses upstream's repository layout, with registered repositories only for now.
     - Repositories on the earlier layout are migrated to `spec-kit-bos`.
  2. **The BOS flavor rebuilt**, split in two (Alex, 2026-11-28):
     - **2a: done, spec 091.** spec-kit · BOS is upstream's commands from the same release as vanilla, rendered for
       BOS's homes, plus a BOS preset (App Target in the spec template) and a BOS extension (UI design, design and
       review, test, as hooks). Upstream's scripts are the `speckit_script` tool; the adapter `speckit-bos-flavor`
       replaces `spec-kit-driver`. The flavor follows spec-kit's releases. The constitution gains Engineering
       (VIII) and flow-back (VI).
     - **2b: done, spec 092.** An app under spec-kit · BOS is upstream's project, `items/<id>/specs/NNN-feature/`.
       The method lays out a new app (`itemUnits`); the data says how an existing one reads (one spec, features,
       sections). `app_spec_create` with an existing app's id starts its next feature. The migration
       `092-speckit-apps.mjs` moved each spec-kit app's one spec to `specs/001-<app>/`, in every checkout. No
       `.specify/` per app: BOS's constitution governs (Alex, Q-B).
  3. **Reconciliation, reporting only: done, spec 093.** Building a preview of a `bos/*` branch tells base (the
     Supervisor's one build path), which runs the Architect Reviewer on the branch's diff, one run per heads; the version
     bar's **Specs** item shows the counts (spec updates, questions, code findings) and the report. Nothing is applied
     and Promote is not held: that is step 4.
- **Step 4, Promote gate:** prepare coupled conflicts in the candidate worktree,
  then require a complete, clear review of the exact base and feature commits
  before landing. Spec updates are still made on the candidate by the user;
  a model's `[agreed]` label by itself does not authorize writes.
- **Step 5, method flavors:** OpenSpec has the opt-in native `bos-driven` schema;
  BMAD installs a design/review preset through team overrides. Standard workflows
  are still available without the BrowserOS preset.
- **Numbering:** 088 is Build Studio's phase graph, not part of this redesign. The slices are 089 onward.
- **Step 3, BOS's own specs: consolidated locally** (plan in user-specs' `structure.md`).
  - The owner index is in place and the item owner specs are merged locally.
    The discrepancy log's findings have been assigned to owners, and the
    old file is no longer a store-root write exception. The cleanup ledger in
    `structure.md` records retirements. The remaining pre-consolidation
    bundles, including their mockups and prior proposals, are preserved
    under `.history/pre-consolidation/` and mapped to the current owners.
    Neither Build Studio nor the VFS lists the archive as active specs.
    Selected post-migration candidates are in `follow-ups.md` beside their
    owners. The active writable store has 87 owner specs in 15 Projects.
  - **core-platform: done** (Alex, 2026-11-28: "I agree"), owners 001–009. 017, 031, 037, 039 and 040 are
    removed; 010, 033, 034, 036, 041, 058 and 086 wait for owners in later Projects.
  - Each Project's spec-vs-code answers that make the code wrong are FRs marked `*(not yet met)*` in their owner:
    `grep -rn "not yet met"` over the store is the code batch's list. It runs after the consolidation, test first,
    and removes each marker it makes true.
  - **The code batch also owes, with no FR of its own:**
    - docs: `configuration-system.md` (tool names `config_list`/`config_set`, `CUSTOM_TABS` table) and
      `config_set`'s own description; `api-reference.md`'s `POST /api/system/setup`; `setup-guide.md`'s Skip;
      the events docs' "final 30 s wait"; a usage page for the Scheduler app; the Lunar Lander page moves into its
      item; AGENTS.md's `doc/` facet is `docs/`;
    - `e2e/fixtures.ts`: the nonexistent Skip button and its swallowed `.catch`;
    - `src/lib/events/loopback.ts` deleted; the bare catches in `EventBell.tsx` and `events/store.ts`;
    - the scheduler's lazy old-store migration (`src/lib/scheduler/migrate.ts`) retired; the `integration` job kind
      and category removed; `accent` and `theme` removed from the OS settings;
    - `tests/apps/docs-fs-write.test.ts:106` expects the `/Docs` fallback and flips with 009 FR-018.
