# Stage: Classify (status `Triage`)

## When

You have oriented (STEP 0) and confirmed you are starting fresh — no status label on the issue — or you are resuming at classification.

## The three labels

| Label | Means | Workflow |
|---|---|---|
| `Bug` | Something is broken | analyze → verify → propose a fix |
| `Feature` | Something new is wanted | draft a spec |
| `Improvement` | An existing feature should be better | draft a spec for the change |

## Labels first

If the issue already carries one of the three (match **case-insensitively**), that is the answer. Accept it even if you would have judged differently, and do not add a second classification label — the reporter's or maintainer's call outranks yours, and a second label makes the board ambiguous.

Every other label on the issue — `documentation`, `chore`, a milestone, a team name — is irrelevant to classification. Ignore it.

## Otherwise infer

Infer from the title and description. Pick the best of the three, **add** that label, and open your comment by stating the inferred type and the one-line reason, so a human can correct you cheaply.

## Labels to apply

1. The **classification label** — additive, permanent.
2. Set the status to **`Triage`** — use the transition procedure in `references/status-labels.md`.

## Post the classification comment

```
**Triage:** classified as **Bug** — <one-line reason>
(classification from the existing `Bug` label / inferred from the description)
Working this now.
```

## Advance

- `Bug` → `references/bug-analyzing.md`
- `Feature` / `Improvement` → `references/spec-drafted.md`

## Edge — truly unclassifiable

No classification label, and an empty or opaque description that could plausibly be any of the three. State that you could not classify it, set `Needs Input`, ask the reporter which of Bug / Feature / Improvement it is, and stop.

Do not guess a type for an empty issue. A wrong guess sends the whole pipeline down the wrong path and buries the reporter's real question under a page of irrelevant analysis.
