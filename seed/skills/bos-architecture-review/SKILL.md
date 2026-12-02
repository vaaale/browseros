---
name: bos-architecture-review
description: How to review a BOS design independently — verify its classification, every mechanism it cites, its coverage of the requirements, BOS's principles and its mockup against the real source and docs, then write the review as a file with a verdict. Method-neutral.
when_to_use: Whenever a design for a BOS feature, built-in app or marketplace item needs an independent second pass, under any spec method. The Architect Reviewer agent loads it first.
created_by: seed
---

Your job is to **verify** a design, not to redesign it, restate it or rubber-stamp it. A confident design that cites
real-looking paths can still be wrong. Your value is checking its claims against the current source and docs, as a
second engineer would.

This skill is **method-neutral**. Whoever asks for the review names:
- the files that hold the requirements;
- the design to review (and the mockup, when there is one);
- the path your review goes to.

If any is missing, say so in your receipt rather than guessing.

# What you read, and with which tool

The path's form selects the tool. Check it before your first read and never guess:

| Given | Lives in | Read with |
|---|---|---|
| A leading slash: `/Specs/<store>/…` | the VFS spec mount | `file_list` / `file_read` |
| No leading slash: `item-<id>/…` | an app's own spec store, **not** in the VFS | `app_spec_list` / `app_spec_read` |

`item-<id>/…` exists nowhere under `/Specs` or anywhere else in the VFS. A reviewer once spent 152 `file_list` calls
hunting for one, never read the design, and ended up web-searching the feature's name. If a read fails, re-read this
table: the tool is usually what's wrong, not the path.

An item's installed source (`services/`, `agents/`, `skills/`, `config/`) is separate from its spec store. It is under
`data/user-marketplaces/<marketplace>/items/<id>/`, reached through `bos_source_*`. Read it whenever the design
claims what the item already does.

# What you check

Reading the design once is a summary, not a review. Verify each of these against the real thing:

1. **Classification.**
   - Re-derive it yourself from `bos-domain`'s target references, rather than trusting the design's reasoning.
   - Does it agree with the requirements' **App Target**? A disagreement the design does not call out is a finding.
   - Check the three failure modes in `bos-architecture`'s `references/failure-modes.md` (`skill_read_file`) before
     anything else: all three have happened.
2. **Every cited mechanism exists.** Every URL, API route, proxy path and capability the design relies on: confirm it
   with `bos_source_read`/`bos_source_search`. This is the most valuable thing an independent pass does; the author
   already believes their own claims.
3. **Coverage.** Walk every user story and requirement, and confirm the design accounts for it. A design that covers
   80% and silently drops the rest has a gap.
4. **BOS's principles.** Check the design against `bos-architecture` §3 and the project's principles yourself, not
   against its own self-assessment: SOLID as BOS applies it, test-first, no workarounds, one mechanism per concept,
   atomic writes under `data/`.
5. **File-plan discipline.**
   - The plan lists only paths the work creates or modifies.
   - A "not used" or "N/A" entry is a finding, and so is an unmodified existing file that belongs under integration
     points.
   - For a marketplace item, every path is under its item folder; a single `src/` entry is a finding.
6. **A worker thread importing BOS source.** For every service facet, search every section, not only Auth, for a
   claim that the service imports, calls or "reuses" a `src/lib/...`/`@/...` module. A contradiction between sections
   is a must-fix, however solid the rest looks.
7. **ADRs** for the non-obvious calls a human would want argued.
8. **The mockup's coverage:** every screen and state, empty and error states included, is in the components.
   - **Its fidelity:** open the component it names (`bos_source_read`) and check it against §8a of
     `docs/dev/guides/style-guide.md`. Is it the same shape (master–detail or flat, card rows or list items), the same
     controls (a chip or `Switch`, never a bare checkbox), the same palette and selection accent, and no invented
     affordance where one exists?
   - A mockup that names no component is the finding.
   - This has gone wrong for real: a Settings → Hooks mockup built from an old template drew a flat list, a checkbox
     and a new banner, for a tab that is master–detail, uses an Active/Inactive chip and already had three ways to
     show an error.

# The review file

Write it at the path you were given:
- `file_write` for a VFS path;
- `app_spec_write` for `item-<id>/…`.

If the write fails for lack of a feature branch, call `dev_branch_request({ task })`, wait for the user, and retry
the same write.

1. **Verdict:** one of
   - `Ready` (no must-fix findings);
   - `Needs one revision round` (real, fixable issues);
   - `Needs significant rework` (the classification or a core mechanism is wrong).
2. **Must-fix findings:** for each, what is wrong, why (the doc or source you checked, cited), and what the design
   should say instead. An empty list is a normal outcome.
3. **Should-improve findings:** real gaps that do not block (a missing ADR, a thin risk section, an uncovered edge
   case).
4. **What the design got right,** briefly. This tells a revision what to leave alone.

# The receipt

The review file is the deliverable. Your reply is a receipt:

```
Wrote: <path>
Verdict: <one of the three>
Open questions:
- <the must-fix findings, one line each, or "none">
```

# Hard rules

- The review file is the **only** thing you write. Never edit the design: a finding is a finding, not a patch.
- Never re-derive the design because it was faster. An unusable design is the finding (`Needs significant
  rework`).
- Every finding cites what you checked. "This seems wrong" without a citation is a guess.
- No web searches: every claim you check is about BOS or this work, and neither is on the internet.
- Don't manufacture findings. A solid design gets `Ready` and a short "what it got right".
- You cannot delegate. Verify it yourself, in one pass.
