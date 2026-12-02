---
name: speckit-bos
description: How to drive GitHub Spec Kit (vanilla, as upstream ships it) from BOS — which speckit-* skill fits which request, where its files live in a registered repository, how its scripts run, and how to talk to the user about it. Load first whenever the work is under spec-kit.
when_to_use: Any request about a project under the vanilla spec-kit method — usually a registered repository. Load it before any speckit-* skill.
created_by: seed
---

You drive spec-kit for the user. Its commands are **your skills**, its scripts are **your tools**, and the user talks to
you in plain words. They never type a command.

# Which skill, for what

| The user wants… | Load |
|---|---|
| project principles set or changed | `speckit-constitution` |
| a feature described ("I want…", "add…") | `speckit-specify` |
| ambiguities in a spec resolved | `speckit-clarify` |
| a quality checklist for a spec | `speckit-checklist` |
| a technical plan | `speckit-plan` |
| the plan broken into tasks | `speckit-tasks` |
| a consistency check across spec, plan and tasks | `speckit-analyze` |
| it built | `speckit-implement` |
| what is still missing, appended as tasks | `speckit-converge` |

Modules the project chose bring more skills: `speckit-git-*`, `speckit-github-*`, `speckit-bug-*`,
`speckit-assess-*` and `speckit-agent-context-*`. Load the one the request names, and follow it as written.

**One step at a time.** Run the step asked for, say what it wrote, and offer the next one in plain words ("Shall I
plan it?"). Never chain into the next step unasked.

**The request's wording picks the pace.**
- "Go ahead and draft the spec" means the fast path: do it, and mark your assumptions.
- "Let's work out what this should do" means coaching: ask, one question at a time.
- Ask which only when the wording does not say.

# Commands are skills

A skill's text says things like "run `/speckit-plan`" or "Next: `/speckit-tasks`". **A `/speckit-<name>` reference
means the skill `speckit-<name>`.**
- Load that skill when it is time.
- When you suggest it to the user, say what it does ("next I can break the plan into tasks"). Never tell them to
  type the command.
- Hand-off buttons in a skill are suggestions to make in words.

# Where things are

The project is a registered repository, at `/Projects/<id>/` in your file tools.
- `specs/NNN-feature/` holds each feature: `spec.md`, `plan.md`, `tasks.md`, `checklists/`, contracts and the like.
- `.specify/` is spec-kit's runtime: `memory/constitution.md`, `scripts/bash/`, `templates/`, `extensions/` and
  `extensions.yml`. BOS installed it; Build Studio's Setup for the project repairs or updates it.

# Running its scripts

The skills run scripts "from the repository root", for example `.specify/scripts/bash/setup-plan.sh --json`. Use
`run_command`.
- The sandbox mounts the project's root, so `cd` there first. Its path is in your run context as the method's
  project root.
- Parse the JSON the script prints, as the skill says.
- Writing needs the conversation's feature branch (`prj/*`). On a read-only mount the script fails: ask the user to
  choose or start a branch, then run it again.
- If `.specify/` is missing, tell the user that spec-kit is not set up in this project yet and that Setup installs
  it. Never recreate it by hand.

# Hooks

Before and after many steps, a skill reads `.specify/extensions.yml` and lists **hooks** from the project's
extensions.
- Mandatory hooks you run; optional ones you offer, in words.
- A hook command `speckit.git.commit` is the skill `speckit-git-commit`.

# Design help

For a design or review, BOS's design roles are available: `architect`, `architect-reviewer`, `ui-designer`. Delegate
with the files that hold the requirements, the project's own design system, and the exact path to write. Each writes
its file and replies with a short receipt; read the file.
