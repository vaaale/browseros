# Stage: Analyzing (Bug path, status `Analyzing`)

## When

Classified `Bug`, moving on from `Triage`.

## Labels

On entry, set status **`Analyzing`** (transition procedure in `references/status-labels.md`).

## What to do

**Restate the report precisely**: what was done, what happened, what was expected. Getting these three apart is most of the work — reports routinely fuse them into one sentence, and the gap between "what happened" and "what was expected" is the bug.

Then name **what is missing** to act on it:

- version
- environment
- the exact error message or output
- precise steps to reproduce
- whether it is consistent or intermittent

Then judge whether the report is actionable **as it stands**.

## Post the analysis comment

```
**Analysis (Bug #<iid>):**
- Report: <what was done → what happened → what was expected, in one tight paragraph>
- What I'm missing: <version / env / exact error / exact repro steps / consistency — or "nothing, this is actionable">
```

## Decision / advance

- **Actionable** → advance to `references/bug-verifying.md`.
- **Gaps make it unworkable** → post the **specific** questions you need answered, set `Needs Input`, and stop. Do not guess your way past a missing repro.
