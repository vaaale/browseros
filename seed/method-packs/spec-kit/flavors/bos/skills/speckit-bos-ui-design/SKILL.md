---
name: speckit-bos-ui-design
description: Build a UI mockup for the feature, in BOS's design system, through the UI Designer
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: BrowserOS
  source: bos:commands/speckit.bos.ui-design.md
  version: 1.0.0
  rendered-by: "BOS"
user-invocable: true
disable-model-invocation: false
---

# UI Design

A mockup of the feature's screens, before any code: what they look like, in BOS's design system, as one file beside
the spec. Skip it for a feature with no screens.

## User Input

```text
$ARGUMENTS
```

The input names the feature, or the feature in the conversation is the one meant. Resolve its folder with `speckit_script check-prerequisites --json --paths-only`
and read `FEATURE_DIR` from the answer.

## Run

1. Delegate to the UI Designer, naming its inputs and its output exactly:
   `agent_delegate(agent: "ui-designer", task: "Mockup for <feature>. Requirements: <FEATURE_DIR>/spec.md. Design system: docs/dev/guides/style-guide.md. Write: <FEATURE_DIR>/mockup.html")`.
   For an app's own spec store the folder is `item-<id>/…`; the agent writes there with `app_spec_write`.
2. It replies with a receipt: the file, the screens it covers, open questions, the components it copied from. Read
   the mockup, not the reply, for the content.
3. Say in a few words what it shows and what it leaves open, and stop. The user decides whether to iterate.