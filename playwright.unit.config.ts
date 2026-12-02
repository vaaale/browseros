import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The streaming guard (tests/_streamed-model-calls.cjs) records every
// non-streamed model request here; the global teardown fails the run if the
// file is non-empty (spec 056 FR-007). `??=`: workers load this config too, and
// must keep the runner's path, which they inherit through the environment.
process.env.BOS_TEST_MODEL_CALL_LOG ??= join(tmpdir(), `bos-unit-model-calls-${process.pid}-${Date.now()}.log`);

// The ONE allowance for a local path or file:// URL as a git remote
// (src/lib/gitops/remote-policy.ts): this suite's fixtures use local bare
// repositories as remotes. No deployment sets it, so product code refuses them
// (integrations/001 FR-011); a test that asserts the refusal clears it for its
// own duration (tests/gitops/remote-url-allow-list.test.ts).
process.env.BOS_TEST_LOCAL_GIT_REMOTES = "1";

// Browser-less unit tests for framework-free core logic (tests/**). No
// webServer, no browser — the Playwright runner is used purely for its TS
// transpilation + reporting:
//   npx playwright test -c playwright.unit.config.ts   (or: npm run test:unit)
//
// Run via `npm run test:unit`, NOT this file's own default `npx playwright
// test -c ...` invocation. That script sets the things this suite needs, all
// via NODE_OPTIONS, because a Playwright config cannot set them itself:
//
//   --require ./tests/_streamed-model-calls.cjs  — refuses and records any model
//     request that does not stream (spec 056); the globalTeardown below fails
//     the run on a recorded one. See that file's header.
//
//   --require ./tests/_no-external-network.cjs  — blocks non-loopback egress in
//     every worker. Not optional hygiene: nothing in src/ short-circuits a model
//     call when no provider is configured (src/lib/agent/model-call/transport.ts
//     sends the request with the api key "MISSING"), so any test reaching runSubAgent
//     otherwise hits a REAL provider — a developer's LAN LLM server or the live
//     Anthropic API, depending on the machine — and its verdict then depends on
//     how fast that external service rejects it. See that file's header.
//
//   --conditions=react-server,
// which is required for any test that transitively imports a module starting
// with `import "server-only"` (most of src/lib/gitops/**). The `server-only`
// package's package.json only resolves to a harmless empty stub under the
// "react-server" export condition (the one Next.js's own bundler sets when
// building the server bundle) — Playwright's TS transform has no idea that
// condition exists, so without it every such import throws
// "This module cannot be imported from a Client Component module" the
// instant the test file loads, before a single test runs. Running this file
// directly via `npx playwright test -c playwright.unit.config.ts` (skipping
// the npm script) will reproduce that failure for any test importing such a
// module.
export default defineConfig({
  testDir: "./tests",
  globalSetup: "./tests/_unit-global-setup.ts",
  globalTeardown: "./tests/_unit-global-teardown.ts",
  testMatch: /.*\.test\.ts/,
  // tests/compaction uses node:test (run via `node --test`), not the Playwright
  // runner — exclude it here so it isn't loaded with the wrong harness.
  //
  // tests/benchmarks asserts ABSOLUTE wall-clock budgets (`avgMs < 0.01`,
  // `perPipelineMs < 2`, …). Those cannot hold in this suite: it runs
  // `fullyParallel` across one worker per core, so a benchmark is timed while
  // competing with ~15 other workers for CPU, and the numbers it measures are
  // contention noise rather than the code's cost. That made it fail
  // intermittently depending only on what happened to be scheduled beside it.
  // It is not a correctness gate, so it does not belong in one — run it with
  // `npm run test:bench`, which gives it the machine to itself (`--workers=1`),
  // where the measurements are both stable and meaningful.
  testIgnore: [/compaction\//, /benchmarks\//],
  fullyParallel: true,
  reporter: [["list"]],
  outputDir: "test-results/unit",
  // A SECOND root, deliberately narrow. `tests/` stays the home for unit tests
  // (AGENTS.md §3) and this is not an invitation to colocate more of them under
  // `src/`; the GitLab integration's specification pins its tests to the
  // module's own `__tests__/` folder, and a test directory the runner does not
  // look in is a test that never runs. It names ONE directory rather than a
  // `src/**/__tests__` glob because of the trap next door: the older
  // `src/lib/integrations/__tests__/` files are not Playwright specs at all
  // (they export a `runAll()`). Those suites, and the other `runAll()` suites
  // under src/, are run by tests/legacy-runall-suites.test.ts — which also
  // fails if a new one is added without being wired.
  projects: [
    { name: "tests" },
    { name: "gitlab-integration", testDir: "./src/lib/integrations/services/gitlab/__tests__" },
    // The GitLab integration's specification pins `gitlab_start_feature`'s test
    // beside the tool, the same way it pins the integration's own. Named
    // explicitly for the same reason as the entry above: a `src/**/__tests__`
    // glob would sweep in `src/lib/integrations/__tests__/`, which is not
    // Playwright specs at all.
    { name: "gitlab-feature-branch-tool", testDir: "./src/lib/assistant/tools/server/__tests__" },
  ],
});
