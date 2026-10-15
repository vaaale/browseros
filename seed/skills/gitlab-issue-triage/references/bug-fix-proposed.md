# Stage: Fix Proposed (Bug path, status `Fix Proposed` → `Needs Review`)

## When

After Verifying — whichever way Verifying came out.

## Labels

On entry, set status **`Fix Proposed`** — you are drafting the resolution. Once the resolution comment is **posted**, set `Needs Review` (terminal) and finish via `references/finalize.md`.

## What to do — two shapes

### (a) Real bug — propose a fix

- The **root cause**, in one paragraph.
- The **change you propose** — a diff, or a precise description of what to change and where (file / function) if you cannot produce an exact diff. "Something in the auth layer" is not a proposal.
- **How a human can confirm it** — the check from Verifying, made concrete.

Do not commit and do not open an MR. You *propose* it.

### (b) Not a bug — propose a disposition

Recommend one of:

- `duplicate of #<n>`
- `works-as-intended`
- `cannot-reproduce`
- `not-a-bug (misconfiguration / user error)`

…with the evidence that supports it. Again: recommend, do not close.

## Post the resolution comment

Shape (a):

```
**Proposed resolution (Bug #<iid>):**
- Root cause: <one paragraph>
- Proposed fix: <diff or precise where/what>
- How to confirm: <concrete check>
```

Shape (b):

```
**Proposed disposition (Bug #<iid>):** <duplicate of #<n> / works-as-intended / cannot-reproduce / not-a-bug>
- Evidence: <why>
```

## Advance

Set `Needs Review`, then follow `references/finalize.md`.
