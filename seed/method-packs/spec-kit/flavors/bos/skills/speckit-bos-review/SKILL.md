---
name: speckit-bos-review
description: Review the feature's design independently through the Architect Reviewer
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: BrowserOS
  source: bos:commands/speckit.bos.review.md
  version: 1.0.0
  rendered-by: "BOS"
user-invocable: true
disable-model-invocation: false
---

# Review

An independent pass over the feature's design: its claims checked against BOS's real source, written as a file.

## User Input

```text
$ARGUMENTS
```

The input names the feature, or the feature in the conversation is the one meant. Resolve its folder with `speckit_script check-prerequisites --json --paths-only`
and read `FEATURE_DIR` from the answer.

## Run

1. Delegate to the Architect Reviewer, naming its inputs and its output exactly:
   `agent_delegate(agent: "architect-reviewer", task: "Review the design of <feature>. Requirements: <FEATURE_DIR>/spec.md. Design: <FEATURE_DIR>/design.md (+ <FEATURE_DIR>/mockup.html). Write: <FEATURE_DIR>/review.md")`.
2. Its receipt names the verdict — `Ready`, `Needs one revision round` or `Needs significant rework`. Read
   `review.md` for the findings.