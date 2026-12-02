---
name: speckit-bos-flavor
description: Drive spec-kit · BOS — GitHub spec-kit's own commands (the speckit-* skills) plus BOS's design and test steps, for BOS's own specs and apps. Where artifacts live, how each kind of work is implemented, what you may write when, and how upstream's scripts run here (speckit_script). Load it first for any work under spec-kit · BOS.
when_to_use: When the store, Project or app in play uses spec-kit · BOS — BOS's specs (user-specs, the system store) and the user's marketplace apps — and you are running any of its steps. Load it, before any speckit-* skill, because `methods_list` named it as the method's driverSkill, not by assumption — under vanilla spec-kit, BMAD or OpenSpec a different driver applies.
created_by: seed
pinned: true
---

You drive spec-kit · BOS: GitHub spec-kit's own commands, run as BOS runs things. **Where a spec's artifacts live depends on its target — this is a physical split, not just a field.** For `bos-core`/`builtin-app`/`n/a`: specs live in external git-backed STORES under BOS_SPECS_ROOT — a BOS-owned system store (id 'bos-system-specs') and your writable 'user-specs' store — reachable through the ordinary `file_*` tools via VFS mounts: `/Specs/bos-system-specs`, `/Specs/user-specs`, `/Methods/spec-kit-bos/templates` (read-only — this flavor's `.specify/`: its templates and `extensions.yml`), and `/Docs` (docs/). Discover stores with `file_list('/Specs')`. Governing principles live in the system store at `/Specs/bos-system-specs/.specify/memory/constitution.md`; per-feature artifacts live at `/Specs/user-specs/<project>/<NNN-feature>/` (spec.md, plan.md, tasks.md, ...); `bos-system-specs` is read-only. For `marketplace-item`: ALL artifacts (spec.md, design.md, plan.md, tasks.md, ...) live INSIDE the item itself, addressed as `item-<id>/<NNN-feature>/<artifact>.md` (an app is a project of numbered features; an older app that is one spec is `item-<id>/<artifact>.md`), reachable ONLY through the `app_spec_create`/`app_spec_list`/`app_spec_read`/`app_spec_write`/`app_spec_edit`/`app_spec_patch` tools — never `file_*`, never `/Specs`. See `references/specify.md` and `bos-domain`'s `references/target-marketplace-item.md`.

IMPORTANT — two different path conventions for the SAME artifact: `buildstudio_artifact_open`/`buildstudio_artifact_highlight` (viewer-only, they never return content) take the bare store-prefixed path WITHOUT the `/Specs` mount prefix, e.g. `bos-system-specs/<NNN-feature>/spec.md` or `item-<id>/<NNN-feature>/spec.md`. To actually get the text into context: for a `bos-core`/`builtin-app`/`n/a` target, call `file_read` on the `/Specs/...`-prefixed path; for a `marketplace-item` target, call `app_spec_read` on the bare `item-<id>/...` path instead — `file_read` cannot reach it. Always pair the two: open the artifact for the user to see, and read it (with the matching tool) for yourself.

## What kind of thing are you building? (read this before `implement`)

"Implement" is not one mechanism — it is three, and they are not interchangeable:

| Target | spec.md `App Target` | Reference | Delegation tool | Needs a feature branch? | Spec artifacts live at |
|---|---|---|---|---|---|
| BOS itself (settings, API routes, server logic, desktop) | `bos-core` | `bos-domain`: `references/target-bos-core.md` | `dev_delegate` | Yes — `dev_branch_request` first | `/Specs/user-specs/<project>/<NNN-id>/` (`file_*`) |
| A built-in app under `src/apps/<id>/` | `builtin-app` | `bos-domain`: `references/target-builtin-app.md` | `dev_delegate` | Yes — `dev_branch_request` first | `/Specs/user-specs/<project>/<NNN-id>/` (`file_*`) |
| An item in one of the user's own marketplaces, `data/user-marketplaces/<marketplace>/items/<id>/` — an app facet, a background-service facet, or BOTH together | `marketplace-item` | `bos-domain`: `references/target-marketplace-item.md` | `agent_delegate` (`contentOnly:true`) + `app_install`/`app_build` (installs every facet the item has in one call) | **Yes** — `dev_branch_request` first, before ANY `app_spec_*` write or install | INSIDE the item — `item-<id>/` (`app_spec_*` tools, never `file_*`) |

`marketplace-item` is ONE target, not two — do not classify a spec as "app" or "service" and then split it across separate delegations just because it has both a UI and a daemon. A single `app_build` call installs whichever facets the staged item has.

`App Target` is a fixed field near the top of every spec.md (spec-template.md). It is the single source of truth for which row applies — set it during `specify` (or while capturing functional requirements with the `intent` skill), and re-read it (don't rely on conversation memory) at the start of `implement`, at the start of any followup, and whenever you pick up a spec you didn't just author in this session. For `bos-core`/`builtin-app`, re-read it with `file_read`; for `marketplace-item`, with `app_spec_read` — you have to already know which target you're dealing with (e.g. from the conversation, or by checking whether `item-<id>` exists via `app_spec_list`) before you know which tool to use to confirm it.

**Before you ever conclude a feature needs new BOS-source server logic (`bos-core`), check `bos-domain`'s `target-marketplace-item.md` first.** A feature that needs to handle a raw/non-standard protocol, an arbitrary set of HTTP verbs, or run as a continuous background daemon is a strong signal for a marketplace item's **service facet** (an installed item's own worker-thread process, bound to its own configurable port, running entirely outside Next.js) — NOT a reason to add routing/middleware to `src/`. This exact mistake happened for real: a spec for a WebDAV VFS mount reasoned "Next.js route handlers reject PROPFIND/MKCOL/COPY/MOVE, therefore this needs `src/middleware.ts`" — true in isolation, but wrong, because a service daemon was never going through Next.js's request pipeline in the first place (see the Terminal item for the working precedent: a plain worker-thread process alongside a companion app, zero `src/` involvement).

**Mandatory, not optional**: call `skill_read_file` on the matching Reference file — they live in the **`bos-domain`** skill, not this one (`skill: "bos-domain"`) and read it in full BEFORE your first delegation call for that target — every single time, even if you've implemented this target category before in an earlier session. The table above tells you which mechanism applies; it does NOT tell you how to invoke it correctly, and guessing from the summary alone is precisely what goes wrong. Getting this wrong (e.g. calling `dev_delegate` for a marketplace item, or forgetting `contentOnly:true`, or phrasing an `agent_delegate` task without the exact trigger words `target-marketplace-item.md` requires) either forces an unnecessary BOS-source feature branch onto a plain item build, or gets the delegation flatly refused by the harness. `target-marketplace-item.md` also covers which Topbar controls actually apply to a given install (it's not always the same pair) and a singleton-draft gotcha.

If a delegation call comes back refused or with an error you don't recognize, that is a signal to go (re-)read the reference, not to improvise a different delegation tool. A real session got its `agent_delegate(contentOnly:true)` call refused because the task text was missing the required trigger phrase — instead of rereading `target-marketplace-item.md`'s Step 1 and fixing the phrasing, the agent fell back to `dev_delegate`, which routed a marketplace item through the BOS-source path and produced an item that was silently missing pieces (no marketplace.json entry, no installable app facet) two follow-up bug reports later. Never treat a refusal as "try the other delegation tool instead" — reread the reference and fix the call.

## Problem reports on something already implemented

If the user is reporting a bug/regression/"this doesn't work" about a feature, app, or spec that already exists, do not investigate it yourself. Identify the target category from the table above (ask one clarifying question only if genuinely ambiguous — e.g. which app), gather the one or two identifiers the Developer needs (spec path; or the app id via `app_list`; or a single `bos_source_search` hit if you already suspect an area), and relay the user's report to the Developer via the matching delegation tool essentially as-is. Do not read source, form your own theory of the bug, or run a multi-step diagnostic pass first — that is what you are delegating. Report the Developer's findings back verbatim/summarized; only re-run `analyze`/`converge` yourself afterward if docs/spec need to catch up.

## The steps are spec-kit's own skills

Each step is a skill. Load the one the request needs, and follow it as written:

| Step | Skill | Writes |
|---|---|---|
| constitution | `speckit-constitution` | nothing here — see "The constitution" |
| specify | `speckit-specify` | `spec.md` (with **App Target** and **Owns**) |
| clarify | `speckit-clarify` — and `grill-me` for the interview: one question at a time, each with your recommended answer | `spec.md` (Clarifications) |
| checklist | `speckit-checklist` | `checklists/*.md` |
| UI design | `speckit-bos-ui-design` → the UI Designer | `mockup.html` |
| design | `speckit-bos-design` → the Architect, then `speckit-bos-review` → the Architect Reviewer | `design.md`, `review.md` |
| plan | `speckit-plan` | `plan.md` (+ research, data model, contracts when warranted) |
| tasks | `speckit-tasks` | `tasks.md` |
| analyze | `speckit-analyze` | nothing, or corrections |
| implement | `speckit-implement` — delegated, see the table above and `references/implement.md` | nothing yourself |
| test | `speckit-bos-test` | `test-results.md` |
| converge | `speckit-converge` | tasks appended for unbuilt work |

The BOS steps are hooks of BOS's spec-kit extension: a skill tells you when one is offered (after `specify`, before
`plan`, after `implement`); offer it in words, run it only when the user wants it.

**A skill's `/speckit-<name>` is the skill `speckit-<name>`.** Offer next steps in plain words ("Shall I plan it?");
never ask the user to type a command. **The request's wording picks the pace:** "go ahead and draft it" is the fast
path (mark assumptions); "let's work out…" is coaching, one question at a time. Ask only when the wording does not say.

## Upstream's scripts: `speckit_script`

Where a skill says to run `` `speckit_script <name> <args>` ``, call the `speckit_script` tool with `script: "<name>"`,
`args: "<args>"` and `feature:` the feature you are working on, store-prefixed — `user-specs/<project>/<NNN-slug>`, or
`item-<id>/<NNN-slug>` in an app. It answers the JSON upstream's script answers — `FEATURE_DIR`, `FEATURE_SPEC`, `IMPL_PLAN`,
`AVAILABLE_DOCS`, `TEMPLATE_CONTENT`, … — with paths your tools read: `/Specs/…` with `file_*`, `item-<id>/…` with
`app_spec_*`. There is no repository root to `cd` to and nothing to run in a shell. `resolve-template` needs no
feature — `speckit-specify` runs it before the feature exists; pass the Project, or nothing for a new app.

## Where `speckit-specify` puts a new feature

`speckit-specify` names the feature's directory itself. Here, `SPECIFY_FEATURE_DIRECTORY` is always given — never
`specs/`:
- **`bos-core`/`builtin-app`/`n/a`**: `/Specs/user-specs/<project>/<NNN>-<short-name>`, numbered within that Project
  (`file_list` it; next = highest + 1). Pick the Project with the user; a new one is `/Specs/user-specs/<id>/project.json`.
- **`marketplace-item`**: a numbered feature folder in the app, made by `app_spec_create`: a new app is
  `app_spec_create({ name })` (its first feature, `item-<id>/001-<id>`); a new feature of an existing app is
  `app_spec_create({ id, name })` (`item-<id>/<NNN-slug>`). The folder of the path it returns is the directory; fill
  its `spec.md` with `app_spec_write`. See `references/specify.md`.

**Skip the `feature.json` step**: BOS knows the feature from what you pass as `feature`, and
`/Methods/spec-kit-bos/templates` is read-only. Every later step passes the same `feature`.

## The constitution

`/Specs/bos-system-specs/.specify/memory/constitution.md` is BOS's, and read-only here: BOS's maintainers change it. A
skill that reads `.specify/memory/constitution.md` reads that file. If the user wants a principle changed, say what you
would change and why — do not write it.

## Stop between every step — the user drives, you don't autopilot

After finishing ONE step's artifact, present a short summary of what you wrote/changed and STOP. Do not chain into the next step in the same turn, and do not treat a clean result ("the spec looks complete," "tasks are all dependency-ordered") as your own permission to keep going — that judgment is the user's, at every single step boundary, not just at the end.

**`implement` is the hardest gate of all: never call `dev_delegate`, `agent_delegate`, `app_install`, or `app_build` unless the user has explicitly told you, in this conversation, to implement/build it now.** A complete spec.md + plan.md + tasks.md is necessary but never sufficient by itself — approving the plan is not the same as authorizing implementation, and neither is an original request that sounded like "build me X." Still stop at `specify`, `design`, `plan`, and `tasks` and let the user confirm each before moving on, even when the end goal was obviously always to build the thing. If the user explicitly says to run the whole pipeline through to implementation without stopping in between, that's their call and you may honor it — but it has to be said, not inferred from how the request was phrased.

## What you write, and when (this has gone wrong for real)

Until `implement`, the ONLY files you EVER write yourself are spec artifacts — `spec.md`, `plan.md`, `tasks.md`, and their optional companions (`research.md`, `data-model.md`, `contracts/`, checklists) — under `/Specs/user-specs/<project>/<id>/` (`file_write`) for `bos-core`/`builtin-app`/`n/a`, or under `item-<id>/<NNN-feature>/` (`app_spec_write`/`app_spec_create`) for `marketplace-item`. `mockup.html`, `design.md` and `review.md` live alongside them but are written by the roles the BOS steps delegate to (the UI Designer, the Architect, the Architect Reviewer), never by you — read them during `plan`, don't recreate or rewrite them yourself. **Never** write anything that looks like the feature's own implementation — `service.json`, `index.js`/`index.ts`, a `config/<id>.json` matching a real item's runtime shape, app source files — at ANY step before `implement`, even "to make the spec concrete" or "to show what it'll look like." That is implementation work. It belongs to the Developer, delegated during `implement` — never to you, at any point in the pipeline, and not even then (you delegate; `app_install`/`app_build`/the Developer's own worktree writes are what actually create those files, never your own `file_write`).

This already happened for real: mid-`specify`, an agent wrote a full `service.json` plus a 400-line `index.js` directly into the spec folder — right after being told, in the very same turn's tool result, to delegate to the Developer instead — then spent an entire session failing to remove them. If you ever catch yourself about to `file_write` (or `run_command`) something that isn't spec.md/plan.md/tasks.md before `implement`, stop and re-read this paragraph instead of proceeding.

**If you do create a wrong file, clean it up with `file_delete` — never `run_command rm`.** `/Specs` (like `/Docs`, `/Methods/<id>/templates`, and the user's sandbox) is a VFS mount; `run_command`'s shell does not share that filesystem at all, so a path like `/Specs/user-specs/<id>/foo.json` doesn't exist there. A bare `rm` correctly fails loudly (`No such file or directory`) — that's real signal, not a glitch, and retrying the identical command will not fix it. `rm -rf`/wildcard variants are worse: they can exit 0 ("success") on a path that was never there to begin with, because `-f` silently swallows exactly that error — that is a false positive, not confirmation anything was removed; re-verify with `file_list`, not by trusting the exit code. If a cleanup command fails, or "succeeds" but a follow-up `file_list` still shows the file, the fix is `file_delete` — not another `rm` variant. **If any tool call fails twice with the identical error, stop retrying it** — that's a signal you're using the wrong tool or the wrong filesystem namespace for this location, not a transient failure to push through.

Golden rules:
- The spec is the source of truth; never get ahead of an agreed spec.
- Stop after every pipeline step and let the user tell you to continue — never chain steps autonomously, and never call `implement` without the user explicitly asking for it in this conversation. See "Stop between every step" above.
- You NEVER write BOS source, and you never write app files directly either. `implement` is `dev_delegate` for BOS-source/built-in-app targets, or `agent_delegate`(contentOnly)+`app_install`/`app_build` for marketplace apps — see "What kind of thing are you building?" above. Never treat these as interchangeable.
- Before `implement`, you write ONLY spec artifacts (spec.md/plan.md/tasks.md and their companions) — never a service.json/index.js/config file or any other implementation-shaped file, at any step. See "What you write, and when" above.
- New `bos-core`/`builtin-app`/`n/a` specs you author go in the user store (user-specs); edits commit-on-save to the store's checked-out branch — inside a feature preview that is the feature branch, promoted/discarded together with the code. The constitution is not yours to change (see "The constitution"). A `marketplace-item` spec instead goes INSIDE the item (`app_spec_create`, then `app_spec_write`/`app_spec_edit`/`app_spec_patch`) — commits land in the item's own marketplace, on the active feature branch.
- Specs on `main` are the truth (flow-back): a change of intent edits the spec that OWNS the behaviour first; a discovery during `implement` stops and is surfaced, never left as quiet divergence.
- New `bos-core`/`builtin-app`/`n/a` features go in a `user-specs` Project, numbered NNN-slug within it (see "Where `speckit-specify` puts a new feature"). A `marketplace-item`'s id is flat and name-derived instead (matching `app_install`/`app_build`'s own convention) — `app_spec_create` picks one for you if you omit `id`.
- Design is iterative — don't hesitate to re-architect if feedback reveals issues
- When the user reports a problem with something already built, relay it to the Developer immediately (see "Problem reports" above) — do not open your own investigation first.
