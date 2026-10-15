# Stage: Draft spec (Feature / Improvement, status `Spec Drafted` → `Needs Review`)

## When

Classified `Feature` or `Improvement`.

## Labels

Set status **`Spec Drafted`** as you draft and post. Once the spec comment is **posted**, set `Needs Review` (terminal) and finish via `references/finalize.md`.

## Where the spec goes

Post it **as a comment on the issue.**

It does **not** go into a BOS spec store and it does **not** start a Build Studio run. The issue is where the conversation is, so the draft belongs there.

## What to do

Produce a **usable draft spec**. It covers:

- the **problem**, and who has it;
- the **user-visible behaviour** as concrete scenarios (Given/When/Then, or numbered steps);
- what is **explicitly out of scope**;
- the **open questions** you could not resolve.

Where the change is visual, describe the **UI concretely** — a small mockup or a described layout beats an abstract paragraph.

The two classifications draft differently:

- **`Feature`** = net-new capability. Spec the behaviour from scratch.
- **`Improvement`** = a change to something that exists. **Start from what exists** — state the current behaviour, then frame the spec as the **delta**. A spec that redescribes the whole feature hides what is actually changing.

## Post the spec comment

```
**Draft spec (<Feature|Improvement> #<iid>):**
## Problem
<who has it, what it costs>
## Current behaviour            (Improvement only)
<what exists today>
## Proposed behaviour
<concrete scenarios; UI described concretely if visual>
## Out of scope
<what this is NOT>
## Open questions
<what you could not resolve>
```

## Advance

Set `Needs Review`, then follow `references/finalize.md`.
