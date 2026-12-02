# Testing

Related reading: [Architecture overview](./architecture-overview.md) ·
[Style guide](./guides/style-guide.md) · [Deployment](./deployment.md)

| Command | What it runs |
|---|---|
| `npm run test:unit` | The unit suite (`tests/**`, Playwright runner, no browser) |
| `npm run test:supervisor` | The Supervisor suite (`tests/supervisor/*.test.mjs`, `node:test`) |
| `npm run test:coverage` | Both of the above, merged into one report over all of BOS |
| `npm run test:bench` | Performance benchmarks (`tests/benchmarks/`), serial |
| `npm run test:e2e` | Browser e2e (`e2e/**`, real BOS via `playwright.config.ts`) |
| `npm run test:compaction` | Compaction tests (`tests/compaction/*.test.ts`) — `node:test` + a TS loader, not Playwright |
| `npm run test:python` | The sandbox's markitdown PDF plugin (`docker/run-command/markitdown-pdf-plugin/tests`) — **pytest**, see below |
| `npm run validate:methods` | Spec-method layer smoke test against a **running** BOS |

### The one Python suite

`docker/run-command/markitdown-pdf-plugin` is a Python package that ships
inside the run_command sandbox image, so its tests are pytest rather than
Playwright, and its dependencies are **not** installed by `npm install`:

```bash
python3 -m venv .venv-python && . .venv-python/bin/activate
pip install -e "docker/run-command/markitdown-pdf-plugin[test]"
npm run test:python
```

The suite builds its PDF fixtures at run time with reportlab rather than
committing binary blobs, and it drives the real `MarkItDown().convert()` rather
than the converter class, so it exercises the entry-point registration too —
which matters, because markitdown *warns* rather than fails when a plugin does
not load.


---

## `@/…` in a dynamically imported module

Playwright rewrites `@/…` specifiers when it TRANSFORMS a file, and it transforms
the statically-reachable import graph. So a static import of a `src/**` module
that itself uses `@/` has always worked — and a **dynamic** one did not:

```ts
import * as store from "@/lib/integrations/secrets/store";   // fine
await import("@/lib/integrations/secrets/store");            // threw
// Error: Cannot find module '@/os/atomic-write'
//   Require stack: …/src/lib/integrations/secrets/store.ts
```

The specifier in the TEST file is rewritten either way. What differs is the
module it loads: reached at runtime, `store.ts` is transpiled but its own
`@/os/atomic-write` is never rewritten.

**It was load-order dependent, which is worse than a plain failure.** If any
earlier file in the same worker pulled that module in through a static graph, it
is already in the require cache and the dynamic import succeeds. The suite is
`fullyParallel` with workers reused across files, so whether a test passed
changed run to run — three `gitlab/__tests__/platform.test.ts` cases failed
together in isolation while one of them passed in roughly one run in three as
part of the whole suite, and `openspec-repo-store-artifact-load.test.ts` flaked
the same way for the same reason.

`tests/_tsconfig-paths.cjs` resolves the aliases declared in `tsconfig.json` at
runtime. It is deliberately narrow: only a specifier matching a declared alias is
touched, and a mapped target that does not exist falls through to the normal
resolver, so a genuinely missing module still fails naming the specifier the
author wrote.

Do **not** "fix" a recurrence of this by rewriting a dynamic import to a static
one. Several tests import dynamically on purpose — after a `beforeAll` has set
`BOS_DATA_DIR`, so module-level state initialises against the right root — and
changing the import form changes what they exercise.

---

## Always run the unit suite through `npm run test:unit`

Not `npx playwright test -c playwright.unit.config.ts`. The npm script sets four
things through `NODE_OPTIONS` that a Playwright config cannot set for itself,
and all of them are load-bearing:

- **`--conditions=react-server`** — `server-only` throws on import unless
  resolved under this export condition, so without it every test that
  transitively imports a `import "server-only"` module fails the moment the
  file loads, before any test runs.
- **`--require ./tests/_no-external-network.cjs`** — the network guard below.
- **`--require ./tests/_no-live-deployment.cjs`** — the live-deployment guard
  below.
- **`--require ./tests/_tsconfig-paths.cjs`** — makes `@/…` resolve at RUNTIME,
  not only in the statically-reachable import graph. See below.

Run it the other way and you get a pile of failures that look like product
bugs and are not.

---

## The unit suite is hermetic: no unit test may reach an external host

`tests/_no-external-network.cjs` is preloaded into every worker and fails any
outbound connection that isn't loopback or a unix socket. Loopback stays open
deliberately — tests spawn real local HTTP servers (`tests/bastion/`) and talk
to `/var/run/docker.sock` (`tests/bastion/image-autobuild.test.ts`).

**This is not hygiene, it's a correctness gate.** Outside the e2e rig, nothing
in `src/` short-circuits a model call when no provider is configured:
`src/lib/agent/model-call/transport.ts` builds a client with the literal api key
`"MISSING"` and sends the request anyway. So any test that reaches `runSubAgent`
makes a real HTTP request, and *which service it hits depends on the machine*:

- `data/provider.json` — before `provider.ts` resolved its path per call, it
  captured `dataDir()` at **module scope**, before any test redirected
  `BOS_DATA_DIR`, so a developer's real provider config could win (the same holds
  for any module that captures a data path at load —
  `bos-lint/no-module-scope-data-path`);
- otherwise `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` from the ambient
  environment — for anyone running the suite from a shell that has them set,
  the live Anthropic API.

Four self-heal tests were doing exactly this. They passed only because an
external service happened to reject the request quickly, and timed out at 30s
whenever it didn't; with a valid key they would have made real billable model
calls from a unit test. `tests/network-guard.test.ts` asserts the guard is
actually installed, because it is wired through `package.json` and would
otherwise be easy to drop silently.

**If a test needs a model run, stub the seam** — `_setAgentLayerForTests`,
`_setDiagnosticianRunnersForTests`, `_setSpineAgentHooksForTests`. Never widen
the guard. `BOS_TEST_ALLOW_NETWORK=1` exists for a one-off local run, not for
committed tests. A test that needs a provider ON THE WIRE (the model call's own
tests) uses the loopback stub `tests/agent/_model-stub.ts`, which speaks Anthropic
Messages, Chat Completions and Responses SSE — and `/embeddings`, scripted per
request (`startModelStub(script, { embeddings })`, 065). A test that needs
embeddings but not the wire replaces the transport with
`_setEmbeddingsTransportForTests`; config, batching, validation and errors stay
real under it.

### …and every model request streams

`tests/_streamed-model-calls.cjs` is preloaded beside the network guard (spec 056
FR-007): it wraps `fetch`, and a model request — a POST to `/messages`,
`/chat/completions` or `/responses` whose body names a `model` (MCP's JSON-RPC to
`/messages` passes) — without `"stream": true` is refused with a 400 the SDK
neither retries nor renames, and recorded in the file named by
`BOS_TEST_MODEL_CALL_LOG`. The unit config's global teardown
(`tests/_unit-global-teardown.ts`) **fails the run** on any recorded violation,
even one the product code caught. `tests/model-call-guard.test.ts` diverts that
log for its own deliberate violation; copy that pattern, never disable the guard.

---

## Some bugs only exist at a boundary

`npm run validate:methods` exists because the unit suite — 1562 tests — caught
**none** of the seven defects found the first time the spec-method layer (044–048)
was exercised against a running BOS. Not because coverage was thin. Because each
one lived at a boundary a unit test cannot cross:

| Boundary | The defect |
|---|---|
| install → restart | a pack registered at install and never again; it vanished on reboot |
| module instance | instrumentation's registry is not the one route handlers read |
| parse → rewrite | a field the parser ignored was **deleted from disk** on the next repair |
| seed memoisation | `ensureSeed` had already run, so installing seeded nothing |
| descriptor → message | a warning naming a phase the target method did not have |
| a separate process | the process helper (058): its children, its death, its restart are only real with a real helper — never stubbed |
| a SIGKILLed parent / a group stop | the helper must end its children when the server dies however it dies; `tests/process/parent-death.test.ts` runs the server as a bundled child process and kills it |
| `next build` | `fork(literalPath)` passes `next dev` and every unit test and fails the production build — the gate is `npm run e2e:rig -- run --prod` (after `--`: npm takes a bare `--prod` as its own `--production`, which sets `NODE_ENV=production` and runs the rig in DEV mode, where `next dev` then never becomes healthy) |

A unit test runs in one process, one module instance, one memoised state. The
fixtures installed and asserted in the same breath, so they could never observe
the gap — and each one passed while its feature was broken.

That is a gap in test **topology**, not coverage. When a feature's contract spans
a restart, a second module instance, or a file BOS rewrites, add a check that
crosses that boundary; asserting the same thing harder inside one process will
not find it.

Two related habits the same episode taught:

- **Drive the path the feature uses, not the helper you just wrote.** Three
  defects survived tests that called a listing function directly while the
  product called `getAgent()`.
- **A fixture that stands in for a missing step cannot detect the step is
  missing.** One test proved a pack worked *when installed as an item* while the
  pack was not distributed as one.

## The unit suite is hermetic about the DEPLOYMENT, not just the network

`tests/_no-live-deployment.cjs` is preloaded alongside the network guard. It
clears the deployment coordinates that every Supervisor-managed BOS process
carries in its environment — `BOS_SUPERVISOR_URL`, `BOS_REPO`,
`BOS_WORKTREES`, `BOS_DATA_CLONES` — and then refuses any `/__supervisor/`
request to the origin that was **inherited**.

**Also a correctness gate, also with an incident behind it.** A self-modifying
agent running `npm run test:unit` inside a live BOS inherits that environment,
and `src/lib/devharness/supervisor.ts` gates on nothing but the presence of
`BOS_SUPERVISOR_URL`:

```js
function baseUrl() { return (process.env.BOS_SUPERVISOR_URL || "")… }
export function supervisorEnabled() { return !!baseUrl(); }
```

So `specfs.writeFile({ branch: "bos/history" })` in a unit test POSTs to the
**live** Supervisor's `/__supervisor/begin`, which creates a real branch, a
real worktree and a real data clone. A production box was found carrying 21
`bos/*` branches — 18 of them fixture names straight out of this suite
(`bos/history`, `bos/lifecycle-test`, `bos/project-layer`, `bos/core-change`,
`bos/follow-the-money`, `bos/from-the-picker`, …) — each with a full copy of
the user's 8.5 GB data dir attached. On a developer machine nothing listens on
the control port, so the suite looks perfectly hermetic and the leak only ever
appears in production.

A test that genuinely needs a Supervisor stands up **its own** fake and points
`BOS_SUPERVISOR_URL` at it (`tests/self-heal/integration-partial-build.test.ts`,
`edge-branches.test.ts`). That keeps working: only the inherited origin is
blocked, because a fixture on its own ephemeral port is not a deployment.

`tests/specs/unit-suite-never-reaches-live-supervisor.test.ts` exercises this
from a **child process**, because the bug only exists across the process
boundary the guard is installed at — a same-process assertion runs after the
guard and cannot see it.

> The general rule: `tests/services/_test-env.ts` documents the same shape of
> leak for `BOS_SPECS_ROOT` (~50 stray projects in a live spec store) and
> `BOS_CANONICAL_DATA` (corrupt conversation fixtures in a real data dir).
> **Sandbox every ambient path a test could resolve, not just the one you are
> thinking about.**

### …and about the data roots

The data roots — `BOS_DATA_DIR`, `BOS_CANONICAL_DATA`, `BOS_SPECS_ROOT` — are not
cleared, they are **replaced**: the same guard gives every worker a scratch root
of its own (`tests/services/.tmp/worker-<pid>`, removed at exit), unless the root
is already inside that sandbox (a child process a test spawned with its test's
data dir keeps it). `useTestDataDir()` pins them per test and restores them at
cleanup — to that scratch root, never to unset (`<cwd>/data`: the developer's own)
or to an inherited value (a deployment's live data).

It matters between tests, where nothing is pinned. The logger flushes on a
timer, so a record a test logged near its end was written after its cleanup —
into whatever the data root had become. A developer's `data/logs` held 4,678 of
this suite's records that way. Pinned by
`tests/specs/unit-suite-never-writes-real-data.test.ts`, from a child process
like its siblings.

**Await the cleanup.** It returns a Promise (it removes the directory once the
logger has settled), and one called bare rejects after its test has passed:
Playwright then reports the failure against whatever test the worker runs next.
`tests/services/test-data-dir-cleanup-awaited.test.ts` refuses a bare
`cleanup();` in any file that uses `useTestDataDir`.

`cleanup()` restores the variables synchronously and removes the directory only
after the logger has settled, so a write already going into it neither fails
(`ENOENT`) nor recreates it; it returns a promise that resolves when the
directory is gone (`tests/specs/test-env-sandbox.test.ts`). That removal is
`removeAfterLogs` (`tests/services/_test-env.ts`), and **every sandbox helper that
pins the data dir tears down through it** — `useSelfHealTestRoot` and the browser
automation sandbox once removed their directories without waiting, and a
`completeFix` log line recreated `self-heal/.tmp/complete-ok-*` after its test
(`tests/self-heal/test-root-cleanup.test.ts`). It also forgets which
plugins were started (`_resetStartedPluginsForTests`): "started" is kept per
process, which is right where the data dir never changes, and made the next
test's switch-on skip `initialize()` — so a Settings load in one test seeded
memory's jobs there and in no later test.

### …and about the checkout it runs from

Test data dirs live **inside** the checkout (`tests/services/.tmp/…`), and git
finds a repository by walking up from its cwd. So a git command in a test dir
that never became its own repo — because an earlier step of the test failed —
ran against **BOS itself**. It happened: `history.test.ts`'s
`commitDirect(userAppsRoot, …)` (`git add -A; git commit`) and
`item-stores.test.ts`'s `git checkout -b bos/testfixture-some-feature` switched
a developer's checkout to a fixture branch and committed their whole
uncommitted working tree as `t <t@t>: spec: write spec.md`. Inside a live BOS
that checkout is the deployment's repo.

The guard puts the checkout's root in `GIT_CEILING_DIRECTORIES`, which every
git a test — or the code under test — spawns inherits: git started below the
root cannot climb into it, so a missing repo is "not a git repository", a loud
failure. Git run *from* the root still finds it. Pinned by
`tests/specs/unit-suite-never-commits-to-bos.test.ts`. The product carries the
mirror‑image guard for the same reason (`data/` sits inside the checkout too):
`commitScoped` refuses a directory its enclosing repository ignores
(`tests/specs/commit-scoped-enclosing-repo.test.ts`).

### …and leaves nothing in it

Everything a test makes in the checkout's scratch dirs — `tests/**/.tmp*/` —
must be gone when the test ends. The global setup empties them, so what is
there afterwards is this run's (a run killed half-way never ran its cleanups);
the global teardown **fails the run** on anything left, naming each fixture once
(`tests/_test-scratch.ts`, `tests/test-scratch.test.ts`). Debris there is not
harmless: `next build` walks the whole project root, and a link left dangling
under it is a fatal panic ([design heuristics](design-heuristics.md), "Turbopack
walks the whole project root"). 9,121 leftovers had piled up before the check
existed. What leaked, and the one way each is now done:

- **A directory beside the data dir** — a preview's clone, a second version —
  comes from `useTestDataDir(...).sibling(name)`, which `cleanup()` removes
  with the data dir. Never `join(dir, "..", …)` by hand.
- **A store that memoises its root** must be let go of at cleanup, or the next
  caller recreates the removed root. The event store memoises
  `<dataDir>/events` at first use: every fixture that pins a data dir calls
  `releaseDataDir()` (`tests/services/_test-env.ts`) at cleanup, and pins it
  through the one `pinDataDir` — the self-heal fixture had a hand-rolled copy
  of both (`tests/events/fixture-cleanup.test.ts`).
- **A registry filled from the data dir** is emptied with it. The method
  registry holds the built-in pack, the packs installed under the data dir and
  the user's forks, and it outlives the dir: a fork one test registered made
  the next test on that worker refuse to fork the same id, so
  `releaseDataDir()` resets it too (`tests/specs/workflows-api.test.ts`, the
  drift test after the fork test).
- **A run a test cancels** is awaited (`run.done`), not just cancelled: a run
  still composing its instructions seeds skills into whatever data dir is
  current — the next test's.
- **A file's own scratch dir** is emptied after EACH test, not once after the
  file: the suite is `fullyParallel`, so the file's other tests may be running
  in another worker.

The runner's own `worker-<pid>` sandbox (above) is live until it exits, after
the teardown, and is the one entry the check passes over.

## An e2e run reaches no model provider unless it means to

The rig sets `BOS_E2E_SCRIPTED=1` and configures no provider. A run whose task has
an `@@e2e` line (on any line of it) is answered by the scripted provider
(`src/lib/assistant/e2e-provider.ts`). Any other model call with no API key and no
base URL is refused before a request is made, as `e2e-unscripted`
(`callModel`, `tests/agent/model-call-e2e-unscripted.test.ts`). Before that, such a
call went to the vendor's public endpoint: every self-heal report in e2e/031 sent a
live, unauthenticated request to api.anthropic.com, and the speed of its 401 decided
which branch of a test ran.

So a server-composed task is scripted through the text it embeds. e2e/002's issues
and notes carry their script, and so does every report e2e/031 files (the
Diagnostician's brief quotes the description, on its own line). A path with no free
text (a workflow-timeout trigger) ends at once and locally as `e2e-unscripted`, which
is deterministic.

## The live provider check is opt-in

`e2e/056-streaming-model-calls-live.spec.ts` runs the model call against a REAL
provider — the user's endpoint (`http://wingman.akhbar.lan:9090`), through its
Anthropic Messages API and its Chat Completions API, with the one resident model
(`Qwen3.8-27B`; a request for another model evicts it). It is skipped unless
`BOS_E2E_LIVE_PROVIDER=wingman`, changes the RIG's provider config (never the
developer's), and runs alone, after the commit (the rig serves HEAD):

```
BOS_E2E_LIVE_PROVIDER=wingman npm run test:e2e -- e2e/056-streaming-model-calls-live.spec.ts
```

## Local repositories as git remotes — `BOS_TEST_LOCAL_GIT_REMOTES`

Product code refuses a local path or `file://` URL as a git remote (the remote-URL
allow-list, `src/lib/gitops/remote-url.ts`): it would read the host's own files.
This suite's fixtures use local bare repositories as remotes everywhere, so
`playwright.unit.config.ts` sets `BOS_TEST_LOCAL_GIT_REMOTES=1`, the one
allowance `remote-policy.ts` reads. No deployment sets it. A test that asserts the
refusal clears it for its own duration (`tests/gitops/remote-url-allow-list.test.ts`,
`withoutLocalAllowance`).

## Fixture branches are named `bos/testfixture-…`

Every `bos/…` branch literal in `tests/` and `e2e/` starts with
**`bos/testfixture-`**, and `tests/specs/test-branch-naming.test.ts` fails the
build if one doesn't.

The reason is the same incident as above. Fixtures were named after the real
feature branches the features had been built on — `bos/follow-the-money`,
`bos/agentic-editor-appearance`, `bos/history`, `bos/core-change`,
`bos/project-layer`, `bos/file-tools-contract`. When a test run created them
for real in a live deployment, nothing distinguished a fixture's debris from
somebody's unfinished work, so cleaning up meant reading each branch and
guessing. A reserved prefix makes that a `grep`.

**Mind the length.** `FEATURE_BRANCH_RE` (`src/lib/agent/feature-branch.ts`) is
`/^bos\/[a-z0-9]+(?:-[a-z0-9]+){0,3}$/` — four dash-separated segments, total.
`testfixture` spends one, so a fixture name gets **at most three more**. Shorten
the name rather than adding a segment; a branch that fails the regex is rejected
by `requireFeatureBranch` far from the test that named it.

Two narrow exemptions, both listed with a reason in the enforcement test's
`ALLOWED` map, and nothing else:

- **validation inputs** — `bos/Has-Upper`, `bos/a-b-c-d-e` and friends exist to
  be *rejected* by `isFeatureBranch`; renaming them changes what is under test;
- **product-generated names** — `selfHealBranch(caseId)` returns
  `bos/self-heal-<id>`, so a test asserting that mapping must spell the real
  output.

Comments are deliberately not scanned: prose quoting the real historical branch
names (or a production log line containing one) is evidence, and rewriting it
would destroy the explanation.

## A chat e2e test owns its conversation, and waits for its own run

E2E specs run in parallel (two workers) against **one** rig, and the Assistant
opens on whichever conversation is active. Two rules follow, both learned from
`e2e/025-surface-agents.spec.ts`:

- **Start a conversation of your own** (the "New … conversation" button) before
  sending. Two tests in one conversation interleave their messages — and since
  049, a send into a conversation with a run in flight is folded into that run as
  a *steer*, so one test's scripted turns were absorbed into the other's run and
  never executed.
- **Wait for the run your send started, not for the Stop button to be absent.**
  In the instant after Send the button is absent because the new run has not
  begun, so the helper returned early and `.last()` matched the previous turn's
  card. Ask the server: one more user turn persisted than before, and no run
  active on the conversation (`sendAndWaitForFinish` in that spec).

- **Don't click through to your chat once the page has run.** A browser serves the
  frontend tools of every run it is attached to (first claim wins — by design, any
  open BOS tab may serve a run), and a fresh page opens the Assistant on the most
  recent conversation: often another spec's, with a run in flight. That spec's
  `ui_preview_open` then opens a window **on your desktop**, over your chat, and
  every click there is hit‑tested against it. `e2e/055-feedback-during-run.spec.ts`
  failed exactly so, beside `013-ui-preview-catalog`. Send with `fill` + `press("Enter")`;
  assertions (`toBeEnabled`, `toHaveAttribute`) need no pointer.

Also mind a tool card's sections: since 045 (FR-015) **Input and Output start
collapsed** and a collapsed section renders nothing — open it (read
`aria-expanded` first; clicking an open one closes it) before asserting on a
result, and expect JSON results pretty‑printed.

## The rig runs your **committed** code

The rig's repo is a `git clone` of this checkout (`provisionRepo` in
`e2e/rig/rig.mjs`), so it serves the current branch's **HEAD** — uncommitted edits
are not in it. An e2e run against a change you have not committed tests the code
*before* the change: a new spec fails (which is a fine red), and a spec you expect
to go green stays red no matter what the working tree says. Commit, then run.

**From a git worktree** too: the clone gets a COPY of what the worktree's
`node_modules` is, even when the worktree links it to the main checkout's — a
copied link would point out of the clone, where Turbopack will not compile
("Could not find the Next.js package") and the rig never becomes healthy
(`copyNodeModules`, `tests/specs/e2e-rig-node-modules.test.ts`). And a stop
ends every process still running inside the rig's root before removing it, so a
failed start whose Supervisor died first does not leave an orphaned
`next-server` writing into a directory being deleted (`endProcessesUnder`,
`tests/specs/e2e-rig-stop-ends-writers.test.ts`).

## Press an app's own buttons inside its frame with a DOM click

Under the rig's `next dev`, opening an app makes Turbopack rebuild (`[Fast
Refresh] rebuilding` … `done`, 100–200 ms), and a Playwright click at page
coordinates that lands in that window never reaches an out-of-process
(opaque-origin) frame: no click event in the frame's document, the frame not
reloaded, its window unmoved — the test then waits for an answer that never
comes, about one run in three. A spec that drives an APP's own controls presses
them with `locator.dispatchEvent("click")`, which is delivered inside the frame;
the desktop's chrome (the Dock, title bars, the traffic lights) keeps real
clicks (`e2e/069-app-opens-own-window.spec.ts`).

## The rig hands over a warm instance

In dev mode Next compiles a route on its first request, which can outlast an
assertion's timeout. So `startRig` (`e2e/rig/rig.mjs`) requests `/` and the
routes the desktop calls while booting (`warmRoutes`) before it reports
**ready**. A route counts as warm once it has **answered**: status and headers
mean Next compiled it and ran its handler. Its body is then closed, never read.
One of these routes, `/api/events/stream`, never ends, and leaving its socket
open kept `npm run e2e:rig start` alive after it printed the origins (T105). A
route that answers with an error status is logged, because a 404 warms nothing.
`tests/specs/e2e-rig-warm.test.ts` checks this against a local server that
streams forever.

## E2E fixtures go into the rig's data dir — `suiteDataDir()`

`npm run test:e2e` runs against the **rig** (`e2e/rig/`), an instance with its
own repo clone and its own data dir under `BOS_E2E_RIG_ROOT`
(default `/tmp/bos-e2e-rig`). A spec that installs a fixture by writing files —
an item, an install symlink, a method pack — must write them where that
instance reads:

```ts
import { suiteDataDir } from "./rig/env.mjs";
const DATA_DIR = suiteDataDir(process.env);
```

Never `process.env.BOS_DATA_DIR || path.join(process.cwd(), "data")`. That line
predates the rig: nothing sets `BOS_DATA_DIR` for the suite (the rig sets it for
the instance), so four specs wrote their fixtures into the developer's own
`data/`. The instance never saw them, six tests failed for that reason alone,
and a run that died before its `afterAll` left debris in a real data dir.
`tests/specs/e2e-rig-env.test.ts` fails on any spec that resolves a data dir
itself. The one exemption is a spec that starts its **own** instance
(`follow-the-money.spec.ts`), and it is listed there with its reason.

Two consequences:

- Don't re-seed what the rig already seeds. `setupComplete` is written by the
  rig (`seedFirstRun`), so a spec needs no first-run-wizard bypass of its own.
- The rig's spec stores start **empty** — there is no spec seed. A spec that
  needs a Project or a feature creates it (AGENTS.md §3); one that assumes a
  developer's local specs fails in the rig. No API writes a store's base (every
  user-specs write needs a feature branch, and the system store is read-only), so
  a Project the test needs to *exist* is a fixture file — `project.json` under
  `suiteDataDir()/specs/<store>/<project>/`, removed in `afterAll`
  (`e2e/037-project-layer.spec.ts`). What a test writes on a branch is then that
  Project's **draft**: in the rig the Supervisor gives the branch its own
  worktree, so the tree draws it from base with the branch's changes grafted in,
  keyed `<path>@<branch>`. (A Project *created* on the branch is a plain folder
  there until it is promoted.) Tree rows carry `aria-expanded`; open one only
  when it is closed.

### Specs share one rig — and BOS restores what the last one left open

Every spec talks to the same instance, so what one leaves behind the next one
starts with:

- **Windows are not restored — but a live conflict session opens one.** A page
  starts with no windows (`createOSStore`). A conflict session that is still
  open, though, is pushed into every tab by design (`ConflictLaunch`, 035
  FR-007/FR-024): Build Studio opens by itself, on its conflict pane, over
  whatever the test is driving. That is why `e2e/035-conflict-resolution.spec.ts`
  runs in the **`desktop-global`** project (below), and the likely source of
  the earlier belief that BOS "reopens" windows.
- **A window's conversation keeps its branch.** Build Studio's embedded chat
  persists its active feature branch, so tests that switch it run in order
  (`test.describe.configure({ mode: "default" })`) and leave it cleared.
- **Fixture ids are per test.** Under `fullyParallel`, two tests purging and
  installing ONE fixture id take it away from each other mid-test
  (`e2e/045-method-packs.spec.ts` gives each its own pack).

### A spec whose state reaches every tab runs in `desktop-global`

`playwright.config.ts` has two projects. `chromium` runs everything else, in
parallel; `desktop-global` runs the specs whose state reaches every open tab —
035, whose live conflict sessions open Build Studio in any page that loads, and
whose `beforeEach` abandons every session (so two of its own tests in parallel
would close each other's); and 061, which turns voice output on and selects a
recording voice engine — global settings, so every page that starts a run
speaks it through that engine, and another spec's chat replies landed in 061's
exact-text assertions (found running it beside 064); and 066, which selects a
recording engine as the global one for the same reason; and 070, which also turns
voice output off with the speaker button and an audio sink on. It runs after `chromium`, one test at a time
(`workers: 1`).

The ordering has two halves, because Playwright's `dependencies` alone skips a
dependent project whenever any test it depends on failed (measured): the
config's `dependencies: ["chromium"]` orders a direct `npx playwright test`,
and `npm run e2e:rig run` runs the projects as two passes, the second with
`--no-deps` so it always runs (`e2e/rig/passes.mjs`). A pass is counted first
with the real `playwright test --list` (`listedCount`), which reads Playwright's
exit 1 on "No tests found" as 0 — until 065 that exit crashed every filtered run
of `chromium`-only specs after its green pass. Each pass writes its HTML
report to `playwright-report/<project>/`; `desktop-global`'s failure artifacts
go to `test-results/desktop-global/`. A filter that leaves one pass empty skips
it; a filter that matches nothing fails. Pinned by
`tests/specs/e2e-desktop-global.test.ts`.

A spec joins it by adding its file to `DESKTOP_GLOBAL` in the config — only for
state the product deliberately pushes into every tab. State a test merely
shares (a config namespace, a fixture id) is the test's to isolate.

### A race is reproduced, not hoped for

A test that "usually" hits a race is a flake waiting to be blamed on the
product. Hold the answer that must lose with `page.route`, release it once the
one that must win is on screen, then assert — `e2e/037-project-layer.spec.ts`
"an older tree answer…" fails every time without `newestRequest`, not one run
in five.

### First request takes ten seconds? Check `localhost`'s IPv6 lookup

Playwright's request client looks `localhost` up for both address families
before it connects. On a host whose `/etc/hosts` names `::1` only
`ip6-localhost` (as stock Ubuntu ships it) and whose `nsswitch.conf` falls
through to `dns`, the IPv6 lookup waits about 10 s for the DNS server — so the
first `page.request` in every test costs 10 s, and a 10 s `expect.poll` budget
is gone before its first answer. Measure it with
`node -e 'require("dns").lookup("localhost",{family:6},()=>{})'` under `time`.
The fix is the host's (`::1 localhost` in `/etc/hosts`), not a longer timeout.

## The process helper in tests

Each Playwright worker gets one real process helper, started by the first call
that needs it. It is never stubbed (Q-10): what a test asserts about a git
command, a `run_command` or an MCP stdio server is what the helper really ran.
A test that kills the helper (`process.kill(_helperPidForTests()!, "SIGKILL")`)
gets a new one on the next call. Wait for the command itself to be running
(a marker file it writes) before killing, not for "any call in flight": BOS
often runs git through the helper first.

`tests/benchmarks/spawn-helper.test.ts` (`npm run test:bench`) times a spawn
directly and through the helper at ~2 GB resident, and
`tests/benchmarks/spec-tree.test.ts` holds Build Studio's tree with a draft
branch to its budget there (058 SC-002) — not e2e/058, where the same tree
measured the other worker's load (400–700 ms under the full run, ~36 ms quiet). Its first import is
`../_tsconfig-paths.cjs`, because `test:bench` does not preload the `@/…` shim
and `package.json` stays as it is.

On the rig, `BOS_RIG_SPAWN_METER=<file> npm run e2e:rig run` records every spawn
of every process the Supervisor starts, with its blocked time
(`e2e/rig/spawn-meter.cjs`). `npm run e2e:rig spawn-report <file>` sums it per
spawning process.

## Suites that are not Playwright specs

Nine files beside their modules (`src/**/__tests__/*.test.ts`) export a
`runAll()` instead of declaring Playwright tests. For a long time nothing ran
them — a test nobody runs passes forever, and one of them pinned a swallowed
error as the intended behaviour. They are now run by
`tests/legacy-runall-suites.test.ts`, one test per suite, and a guard in the
same file fails when a `runAll()` suite exists that is not wired in. Write new
tests as Playwright specs under `tests/`; if you add a `runAll()` suite anyway,
wire it there.

## Rules enforced by a test, not by review

The HTTP proxy matcher tests run Next's matcher in a child process
(`tests/http/_next-matcher.cjs`). The child initializes Next's Node environment
before loading its testing entry point, so Next's diagnostics have working
async-local storage. Keep that initialization out of Playwright workers.

- **Swallowed errors are lint errors** (`eslint.config.mjs`): an empty catch,
  `.catch(() => x)` with no parameter, and a parameterless `catch {` — an error
  that is never bound cannot have been inspected. The selectors themselves are
  pinned by `tests/config/lint-rules.test.ts`, which runs ESLint out of process
  (inside the Playwright runner it crashes on `NODE_OPTIONS`). The `BASELINE`
  list in `eslint.config.mjs` is files that violated a rule when it landed:
  **never add to it**, and remove a file from it when you touch it — fixing its
  sites is part of that change.
- **Data paths resolve per call** — `bos-lint/no-module-scope-data-path` (see
  [design heuristics](design-heuristics.md)).
- **Processes start through `@/lib/process`** —
  `bos-lint/no-direct-child-process` refuses `child_process` and the MCP SDK's
  `StdioClientTransport` in `src/` outside the process module and `__tests__/`
  (`tests/process/lint-rule.test.ts`; `tests/process/no-direct-spawn.test.ts`
  counts the product paths' spawns from the worker: zero).
- **Source files are text.** A raw NUL byte in a `.ts` file makes `grep`/`rg`
  treat it as binary, so every search silently skips it. Write `\u0000`;
  `tests/os/source-files-are-text.test.ts` fails on a raw one.

## Determinism rules

The unit suite is `fullyParallel` with one worker per core, and **Playwright
reuses a worker process across test files**. Two consequences:

**1. Absolute wall-clock assertions don't belong in it.** A test timed while
~15 other workers compete for CPU measures contention, not code. That is why
`tests/benchmarks/` is excluded from `test:unit` (see
`playwright.unit.config.ts`'s `testIgnore`) and has its own
`playwright.bench.config.ts` with `workers: 1`, where its budgets
(`avgMs < 0.01`, …) are both stable and meaningful.

**2. Process-global state leaks between files.** A test that mutates a
`globalThis` registry and doesn't restore it corrupts whichever file the worker
picks up next — and the failure surfaces in that innocent file, which makes it
very hard to read. Reset helpers must cover *everything* the code under test
writes, not just its own singleton: `resetServiceSingletons()` dropped the
service-tool bridge but left the two registries the bridge populates
(`__bos_dynamic_capabilities__`, `__bos_dynamic_tool_groups__`), which
intermittently failed the ADR-1/R3 migration invariant over in
`tests/agent/tool-groups.test.ts`.

**A once-per-process memo is a leak too, and a quieter one.** The two above
corrupt the next file; a memo does the opposite — it makes the next file's
setup silently NOT happen. `ensureStoresOnce` was a bare `let ensured` flag, so
the first test in a worker seeded ITS `BOS_SPECS_ROOT` and every later test got
a no-op over an empty root. `specTree()` then returned no directory-scanned
stores at all, and an assertion about `user-specs` passed or failed on test
ORDER: `item-store-branch-badge.test.ts` passed in the full suite and failed
when run alone, which reads as "the test is broken" rather than "the seed never
ran". Key such a memo by whatever the work depends on — the spec root, the data
dir — exactly as `installedPacksReady` does. A cache keyed by nothing is a
cache that cannot be invalidated.

**A memo keyed correctly can still carry one test's answer into the next.**
The Supervisor `begin` memo (`src/lib/devharness/supervisor.ts`) is keyed by
branch, which is right in production — and wrong between two tests that fake
DIFFERENT Supervisors for the same fixture branch. In `spec-fs-core.test.ts`
one test's fake worktree was handed to the next test after the first had
deleted it. So a file that fakes the Supervisor calls
`__resetBeginMemoForTest()` inside its own stub, on install AND on restore;
`tests/specs/test-branch-naming.test.ts` enforces it for every such file.

**Work a test starts and does not await outlives it.** The self-heal spine
launches the Diagnostician and the Build Studio pipeline fire-and-forget, by
design. A test that reaches either through the DEFAULT hook starts a real model
run that keeps going after `cleanup()` — whose drain only covers writes already
on the store's chain — and lands its writes in whatever data root the NEXT test
set: `diagnosing` on another test's case `0001`, a capabilities migration over
another test's agents. Stub every seam a test's path can reach, including the
ones it does not assert on, and remember that an `emit` is delivered to every
executor already registered in the worker — `registerSelfHealSpine()` stays
registered after the file that called it. When the victim is not the culprit,
attribute it with a trap rather than by reading (AGENTS.md §1.4): log the data
root and stack at the write, loop the suite, then trap one level further up.

**Don't wait on a window a fixture only holds open briefly.** Signal it
instead. `ServiceManager.test.ts`'s crash fixture used to `process.exit()` on a
50ms timer while the test polled every 10ms for the state that existed inside
that window; under load the tick slipped past it, the window closed unseen, and
the wait could then never succeed. It now exits when the test drops a
`.exit-now` file, so the ordering is guaranteed rather than probable.

**A module loaded fresh must not split the worker in two.** Loading a module
fresh (to re-run its module-scope state) by deleting it from `require.cache` and
leaving it deleted made every LATER `require` in the worker get the new instance
while modules already loaded kept the old one: `mcp-server-list-allowlist.test.ts`
patched `getAgent` on one instance while the MCP gateway called the other, and
failed whenever the worker ran a store-reloading test first. Use
`freshModule(require.resolve(…))` (`tests/services/_fresh-module.ts`), which
restores the original entry before returning.

Raising a timeout is almost never the fix for either class. If a wait can miss
its condition entirely, a longer wait just fails more slowly.

---

## Coverage

`npm run test:coverage` reports over **all of BOS**: `src/**` (`.ts` + `.tsx`),
`bastion/src/**`, and `tools/supervisor/**`. Config is `.c8rc.json`; output
lands in `coverage/` (gitignored) — `coverage/index.html` for the browsable
report, plus `lcov.info` and `coverage-summary.json` for editors and CI.

It runs **two** suites and merges them:

```
rm -rf coverage                                    # coverage:clean
c8 --no-clean --reporter=none npm run test:unit    # src/** and bastion/src/**
c8 --no-clean --reporter=none npm run test:supervisor   # tools/supervisor/**
c8 report                                          # one merged report
```

The merge is the point, and `--no-clean` is what makes it work: the two suites
have different runners (Playwright for `tests/**/*.test.ts`, `node:test` for
`tests/supervisor/*.test.mjs`), so each writes its raw V8 dumps into the shared
`coverage/tmp/` and the final `c8 report` reads both. **Running only one of
them and reporting would show the other's tree at 0%** — which is precisely the
kind of number a coverage report exists not to produce.

Two things to know about reading it:

- **`all: true` counts files no test ever loads.** A React component the unit
  suite never renders contributes its whole line count to the denominator at 0%.
  That is deliberate: the alternative is a percentage computed only over files
  that happened to be imported, which flatters itself. `.c8rc.json` narrowed to
  nine `src/os` files once reported **99.3%** while ~760 shipped files sat
  outside the report entirely.
- **`tests/compaction/` is not in the run.** It is `node:test` over `.ts` with
  extensionless imports, which does not resolve under `--experimental-strip-types`
  on Node 22; `src/lib/agent/compaction/**` is still *in* the report, credited
  with whatever `test:unit` exercises.

`tests/specs/coverage-scope.test.ts` is the gate: it walks the three source
trees and asserts every file matches `.c8rc.json`'s globs, resolved through
`test-exclude` — the same matcher c8 itself uses, so the test and a real run
cannot disagree. Add a source tree and it fails until the config includes it.

`coverage/tmp/` holds the raw V8 dumps and is large (~160 MB). `coverage:clean`
removes it at the start of every run, so it does not accumulate; keeping it
after a run is what lets you re-run `npx c8 report` without re-running the
suites.

A separate, **enforced** gate exists for one subsystem: `.c8rc.self-heal.json`
requires 95% lines/branches over `src/lib/self-heal/**` — see
[self-healing](./self-healing/self-healing.md). The repo-wide report has no
threshold; it is a map, not a gate.
