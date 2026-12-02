---
description: "Run the feature's tests and record the result"
scripts:
  sh: scripts/bash/check-prerequisites.sh --json --paths-only
---

# Test

The feature's tests, run, and the result kept beside the spec.

## User Input

```text
$ARGUMENTS
```

The input names the feature, or the feature in the conversation is the one meant. Resolve its folder with `{SCRIPT}`
and read `FEATURE_DIR` from the answer.

## Run

1. Run the tests with `buildstudio_run_tests` for the feature.
2. Write what ran and what passed or failed to `<FEATURE_DIR>/test-results.md`, opening with `**Status**: PASSED` or
   `**Status**: FAILED` — the file is the record, and the Status line is what completes the step; a run that is not
   written down did not happen for anyone reading the spec later.
3. A failure is reported as it is, with its output: never as a pass, and never retried until it goes green.
