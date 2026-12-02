---
name: speckit-bos-test
description: Run the feature's tests and record the result
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: BrowserOS
  source: bos:commands/speckit.bos.test.md
  version: 1.0.0
  rendered-by: "BOS"
user-invocable: true
disable-model-invocation: false
---

# Test

The feature's tests, run, and the result kept beside the spec.

## User Input

```text
$ARGUMENTS
```

The input names the feature, or the feature in the conversation is the one meant. Resolve its folder with `speckit_script check-prerequisites --json --paths-only`
and read `FEATURE_DIR` from the answer.

## Run

1. Run the tests with `buildstudio_run_tests` for the feature.
2. Write what ran and what passed or failed to `<FEATURE_DIR>/test-results.md`, opening with `**Status**: PASSED` or
   `**Status**: FAILED` — the file is the record, and the Status line is what completes the step; a run that is not
   written down did not happen for anyone reading the spec later.
3. A failure is reported as it is, with its output: never as a pass, and never retried until it goes green.