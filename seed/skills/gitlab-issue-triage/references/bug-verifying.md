# Stage: Verifying (Bug path, status `Verifying`)

## When

After Analyzing, once you have judged the report actionable.

## Labels

On entry, set status **`Verifying`** (transition procedure in `references/status-labels.md`).

## What to do

**Verify means assess plausibility and identify the likely root cause** — from the description plus any code you can actually reach (a repository exposed through your MCP server, files you can read).

It does **not** mean reproducing the bug in a running environment. You have no environment.

If you have no code context at all, say so explicitly in the comment and reason from the description alone. A **clearly-labelled hypothesis is useful; a hypothesis dressed up as a verified finding is not** — the reader's next action depends entirely on knowing which one you handed them.

State what would confirm or rule out your root-cause theory.

## Post the verification comment

```
**Verification (Bug #<iid>):**
- Plausibility: <high / medium / low — one line why>
- Likely root cause: <your theory, and whether it is code-confirmed or inferred>
- Code context available: <yes — <what you read> / no — reasoning from the description alone>
- What would confirm this: <a concrete check>
```

## Decision / advance

- **Looks like a real defect** (or a defensible hypothesis of one) → advance to `references/bug-fix-proposed.md`.
- **You conclude it is *not* a bug** — misconfiguration, duplicate of #`<n>`, works-as-intended, or cannot-reproduce → **still** go to `references/bug-fix-proposed.md`. That stage handles the "propose a disposition" shape. You never close it yourself; you recommend what the human should do.
