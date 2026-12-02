---
name: speckit-bos-design
description: Write the feature's structural design through the Architect, then have it reviewed
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: BrowserOS
  source: bos:commands/speckit.bos.design.md
  version: 1.0.0
  rendered-by: "BOS"
user-invocable: true
disable-model-invocation: false
---

# Design

The feature's structure — what it is built from, grounded in BOS's real subsystems — written by BOS's Architect and
checked once by its Architect Reviewer. Worth it for a service or anything with its own port, a change across
several subsystems, or an App Target that is not obvious; skip it for a small, obviously-scoped change.

## User Input

```text
$ARGUMENTS
```

The input names the feature, or the feature in the conversation is the one meant. Resolve its folder with `speckit_script check-prerequisites --json --paths-only`
and read `FEATURE_DIR` from the answer.

## Run

1. Delegate to the Architect, naming its inputs and its output exactly:
   `agent_delegate(agent: "architect", task: "Design <feature>. Requirements: <FEATURE_DIR>/spec.md (+ <FEATURE_DIR>/mockup.html if it exists). Principles: /Specs/bos-system-specs/.specify/memory/constitution.md. Write: <FEATURE_DIR>/design.md")`.
2. Its receipt names its classification and whether it agrees with the spec's **App Target**. If it does not, correct
   the spec's App Target now — not at implement.
3. Run /speckit-bos-review for the design. On "Needs one revision round" or "Needs significant rework",
   delegate back to the Architect once with the review file, then stop: report what remains to the user rather
   than looping the two agents.