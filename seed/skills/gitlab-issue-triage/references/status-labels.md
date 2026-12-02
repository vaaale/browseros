# Status labels — model, mechanics, and side states

Read this once at the start of a run. Every stage reference defers to it for the "how".

## Two families of label

**Classification labels** — `Bug`, `Feature`, `Improvement`. **Additive and permanent.** Set exactly one, once, and never remove it — not at the end, not on failure.

**Status labels** — where you are in the pipeline. **Transient; exactly one is active at any moment.**

## The status set

Three kinds, and the kind decides who moves it. In a **work stage** you advance on your own. At a **human-waiting gate** you stop, and only an Approver's `/approve` comment moves it — BrowserOS tells you whether a comment is one (`references/notes.md`); any other comment is feedback. A **side state** is a stop, not a detour.

### Work stages — you advance these yourself

| Status | Path | Means |
|---|---|---|
| `Triage` | all | Classified, beginning work |
| `Analyzing` | Bug | Restating the report, naming what is missing |
| `Verifying` | Bug | Assessing plausibility and root cause |
| `Mockup` | Feature / Improvement with a UI surface | Writing `mockup.html` to the feature branch (a `file_write` — never a live preview surface) |
| `Design` | Feature / Improvement | Writing `design.md` to the feature branch |
| `Plan` | all, after design approval | Writing `plan.md` to the feature branch |
| `Tasks` | all, after design approval | Writing `tasks.md` to the feature branch |
| `Implementing` | all, after design approval | `dev_delegate` is building it on the branch |

### Human-waiting gates — you STOP here

| Status | Path | Means, and what a comment does |
|---|---|---|
| `Fix Proposed` | Bug | **Gate 1.** The draft fix is posted as a comment. Approval → branch + real `spec.md` (`references/approve-spec.md`). Feedback → revise, re-post, stay. |
| `Spec Drafted` | Feature / Improvement | **Gate 1**, the parallel of `Fix Proposed`. Same two outcomes. |
| `Design Complete` | all | **Gate 2.** The real `spec.md` (+ `mockup.html` + `design.md`) are on the branch and attached to the issue. Approval → plan, tasks, implement (`references/approve-design.md`). Feedback → revise the design, stay. |
| `Needs Review` | all | **The promotion gate.** The **implementation is complete and the preview is healthy**. The user promotes — you never do. Feedback → revise the implementation, re-post, keep `Needs Review`. |

> `Needs Review` changed meaning. It used to mean "I posted my draft"; that is now `Spec Drafted` / `Fix Proposed`. `Needs Review` is the END of the pipeline, after the implementation, and the only act left is the user's promotion.

### Side states

| Status | Path | Means |
|---|---|---|
| `Needs Input` | any | Blocked, waiting on a human |
| `Failed` | any | Errored, explanation posted |

## The single-active invariant

**Exactly one status label is active at any moment.** Nothing in BOS enforces this — it is yours to maintain. An issue wearing two status labels is worse than useless to the human reading the board: it says the pipeline lost track of itself.

You are also the **repair**. If you find two status labels already on the issue (a previous partial run), remove **both** and set the correct one for where you actually are.

## HOW to apply a transition

The canonical procedure, used by every stage:

1. Read the issue's current labels.
2. Remove **every** status label present.
3. Add the single new status label.

**Two MCP shapes** — discover which your server exposes (`mcp_server_tools`) rather than assuming:

- **(a) `add_labels` / `remove_labels` style** — call remove for each status label present, then add the new one.
- **(b) `update_issue` taking a complete label list** — build it as `(current labels − all status labels) + [new status label]`. Computing it that way preserves the classification label and anything the team added by hand; sending a bare `[new status label]` would silently wipe both.

**Advance the label as you ENTER a stage, not after you finish it**, so someone watching the board sees where you are rather than where you were.

## The full transition map

```
(open) → Triage → ┬ Bug:                 Analyzing → Verifying → Fix Proposed ┐
                  └ Feature/Improvement: Spec Drafted ────────────────────────┤
                                                                   GATE 1 ────┘
                                     │ approval                      │ feedback
                                     ▼                               └─ revise, re-post, STAY (no branch)
              gitlab_start_feature → spec.md → [Mockup → Design] → Design Complete   GATE 2
                                     │ approval                      │ feedback
                                     ▼                               └─ revise, re-post, STAY
              Plan → Tasks → Implementing → Needs Review   GATE 3 — the USER promotes

any stage → Needs Input  (stop)
any stage → Failed       (stop)
```

A gate is only passed by an approval — the `/approve` command from one of the integration's Approvers, which BrowserOS verifies and states in your task. Never advance through one on your own initiative, and never advance past `Needs Review` at all — **you never promote and you never merge**.

## The side states

Reachable from any stage. Both are stops, not detours.

- **`Needs Input`** — you need something only a human can give: a missing repro, a product decision, credentials. Post the *specific* question(s) as a comment, set the label, and **STOP**. Do not guess and carry on — a guess buried three stages deep is far more expensive to unwind than a question asked now.
- **`Failed`** — you hit something you cannot work around. Post exactly what failed and how far you got, set the label, and stop. A `Failed` issue with an explanation is recoverable; one that just stops is not.

## Loop awareness

Your own comments and label changes fire GitLab webhooks, and the two are treated differently:

- **Label changes** are issue hooks with `action:"update"`. BOS ignores them. Relabel freely.
- **Comments** are `note` hooks, and BOS **does** re-dispatch you for them — because that is how a human drives this pipeline from GitLab. It cannot tell your comment from theirs; only you can.

So every comment you post buys you one more dispatch, on which you will find your own note on top and must do nothing. That is by design and it terminates there — see `references/notes.md`, which is the file that decides.

Two consequences for how you write:

1. **Be economical.** Batch a stage's comment and its label change into one comment rather than chattering at the issue. Each extra comment is an extra no-op run.
2. **Make your comments recognisable as yours.** Open each one with the bolded stage prefix its reference specifies (`**Triage:**`, `**Analysis (Bug #…):**`, `**Status: Needs Review.**`, …). If your MCP server exposes no "who am I" tool, that prefix is the only way a later run can tell your notes from a human's.
