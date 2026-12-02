# Design heuristics & gotchas

Hard‑won rules baked into the code. Violating these is how BOS breaks subtly.

---

## Server vs. client

- Server‑only modules start with `import "server-only";` and may use Node
  (`fs`, `child_process`). They can only be imported by route handlers / server
  components.
- Client components start with `"use client";`.
- `src/os/types.ts` and the `workflows/types.ts`‑style "types" files are
  framework‑free **on purpose** — safe to import from both sides. Keep them that way.

## Hydration

`src/app/page.tsx` SSR‑seeds the store. The **first client render must match the
server markup** — don't introduce client‑only initial state. `desktop.spec.ts`
fails on hydration mismatch; treat it as a tripwire.

## Windows are `transform`-positioned — `position: fixed` UI inside one needs a portal

`Window.tsx` positions every app window with a CSS `transform`, which makes the
window the containing block for any `position: fixed` descendant — a naive
`fixed inset-0` modal or `fixed left/top` context menu built inside an app
resolves against the window's own bounds, not the real viewport, so it renders
offset by wherever the window has been dragged (found via a real Build Studio
context menu appearing far from the click point). Portal to `document.body`
(`createPortal`) for any fixed-position overlay/menu — see
`scheduler/index.tsx` or `build-studio/Dialogs.tsx`/`HistoryDialog.tsx`. The
style guide's Modal/dialog recipe (`guides/style-guide.md` §"Modal / dialog")
assumes this too — copy the portal along with the JSX, not just the JSX.

## Native `window.confirm`/`alert`/`prompt` risk a React "flushSync" warning

A synchronous blocking dialog re-enters the event loop mid-handler, which can
collide with a `useSyncExternalStore`-backed update that follows it (e.g. the
conversations store), tripping React 18's "flushSync was called from inside a
lifecycle method" warning. Use a styled dialog (the `ConfirmDialog`/
`PromptDialog` pattern) or a lightweight inline arm-then-click-again
interaction instead — see `AgentSelector.tsx`'s conversation-delete button.

## The VFS is not the source tree

File tools + Files app see only `data/vfs`. BOS source is read through the
repo‑scoped `bos_source_*` tools — read-only, jailed to the repo and refusing
`data/` (`src/lib/dev/repo-fs.ts`) — and edited by the developer agent on a
feature branch. Never look for BOS code in the VFS.

A layer with a namespace of its own — the VFS, a skill's bundled files — reports
failures **in that namespace**. Node's filesystem errors carry the host path they
failed on; let one through and an agent copies `/home/…/data/vfs/…` into its next
`file_read`, which can never resolve it. Re-raise with `fsErrorAt`
(`src/os/fs-error.ts`): same `code`, the caller's path, the original as `cause`.

## Atomic writes everywhere under `data/`

Use `writeFileAtomic` (temp + rename). It's the contract that makes the DataFS
**hardlink** isolation safe (a write creates a new inode; the shared canonical file
is never mutated). A non‑atomic write breaks preview isolation and crash‑safety.

`writeFileSync` opens with `O_TRUNC`: it empties the file *before* attempting the
write, so a write that then fails leaves **zero bytes**, not the old content. The
bastion's instance registry was found at 0 bytes after the host hit its disk quota
for exactly this reason. This applies to the bastion's own `/data` too, which has
no `writeFileAtomic` to reach for — write the temp file and `rename` it by hand.

## Probe a capability by performing it, against the real pair of paths

A probe that tests something *adjacent* to the operation reports on the wrong
thing, and the report is then trusted. DataFS asked "can this filesystem
hardlink?" by linking a file to its own sibling inside `data/` — always true —
when the operation is a link from `data/` into the **clone root**, a different
bind mount in the bastion, where `link(2)` returns `EXDEV` on every file. The
answer was "hardlink isolation available" on a deployment where it was
impossible, and the clone layer silently degraded to a full copy per branch until
a production disk filled.

Related: a **fallback that hides a failure** is the second half of that bug.
`provisionClone` now returns the method it *actually* used, and an explicitly
configured method that cannot work is an error, not a warning nobody reads.

## A test running inside BOS can modify BOS

BOS is a product that runs its own test suite. A self-modifying agent typing
`npm run test:unit` is a NORMAL thing here, and that process inherits the live
deployment's coordinates — `BOS_SUPERVISOR_URL`, `BOS_SPECS_ROOT`,
`BOS_CANONICAL_DATA`, `BOS_REPO`. Anything in `src/` that resolves a path or an
endpoint from the ambient environment will therefore, in a unit test, resolve
the **running deployment**.

This has now happened three times: ~50 stray projects in a live spec store, 8
corrupt conversation fixtures in a real data dir, and 18 fixture-named `bos/*`
branches — each with a full copy of an 8.5 GB data dir — created through the
live Supervisor's `/__supervisor/begin`. Every one of them was invisible on a
developer machine, where nothing is listening and the ambient vars are unset.

`tests/_no-live-deployment.cjs` and `tests/services/_test-env.ts` are the two
enforcement points. When you add an env var that names something live, add it
to one of them in the same change.

## Discovery must not provision

Scanning for things (branches, items, stores) is cheap and runs at boot; building
them is not. `restorePreviews()` used to materialize a worktree + data clone for
every `bos/*` branch it found, for previews its own comment called "not-built" —
~200 GB of copying per restart on a box with 21 abandoned branches. Register what
you discover; pay on first use.

## `data/` layout changes migrate forward

The Supervisor shares one canonical `data/` across versions and **promote is
code‑only**, so a branch's preview and base read the same data. The rule used to be
that every storage change stays readable by the previous version. **That rule is
waived for now** (071): BOS has one user, so a change to `data/` need not stay
readable by older code. What is not waived:

- **Existing data is migrated**, by one migration under `tools/migrate/` that plain
  Node can run — canonical data, every data clone and every code worktree — and the
  Supervisor runs it at startup, before anything reads what it moves
  (`tools/supervisor/lib/data-migrations.mjs`).
- **BOS without a Supervisor does not half-read the old layout**: a boot step
  refuses on it, names the command, and every step that depends on it is skipped
  (071's `user-marketplaces-layout`).
- **A branch whose code predates the migration breaks** in its preview until it is
  updated from base — said in the Supervisor log, not shimmed.

Restore the old rule before BOS has a second user.

## Never capture a `data/` path at module load — resolve it per call

`dataDir()` is not a constant for the life of a process: every Supervisor-managed
preview runs with its own `BOS_DATA_DIR`. A module-level
`const FILE = path.join(dataDir(), "x.json")` binds whichever directory was current
when the module was *first imported*, so later reads and writes land in a directory
the caller has already left.

```ts
const FILE = path.join(dataDir(), "mcp-servers.json");   // ✗ bound once
function file() { return path.join(dataDir(), "mcp-servers.json"); }  // ✓
```

Documented here as "found twice" (`provider.ts`, `mcp/store.ts`), it was then
found seven more times — one of which made a unit test write into the
developer's real `data/voice-config.json`. It is invisible to most tests, because
a fixture that sets `BOS_DATA_DIR` inside a test body runs *after* the import that
captured the path: the sandbox appears to work and the module quietly reads the
real `data/`. It is now a lint error — `bos-lint/no-module-scope-data-path`
(`eslint.config.mjs`) flags `dataDir()`, `canonicalDataDir()`, `specsRoot()`,
`dataClonesDir()` and `cloneSource()` evaluated outside a function — and
`tests/os/data-paths-follow-data-dir.test.ts` crosses the boundary for real
(import under one data dir, call under another).

## Data that must outlive a preview resolves through `canonicalDataDir()`

A preview runs on a throwaway clone of `data/`, so anything written there is gone
when the preview is discarded. A few things must not be: conversations
(`vfs/Documents/Chats`), logs, the scheduler's election lock, and each item's own
data and app storage (`app-data/<id>/`, 057). They live in **canonical** data —
`BOS_CANONICAL_DATA` under the Supervisor, `dataDir()` without one. That rule is
stated once, `canonicalDataDir()` in `src/os/data-dir.ts`, read per call like
`dataDir()`; `vfs.ts`, `logging/paths.ts`, `scheduler/lock.ts`,
`bos-plugins/item-data.ts` and `apps/app-storage.ts` call it rather than read the
env var themselves (057 FR-012, `tests/os/canonical-data-dir.test.ts`). A new
cross-version store calls it too. Canonical data is shared by a base and a preview,
so the per-process write queue does not order their writers against each other.

## A damaged state file is an error, never "nothing saved"

Almost every module that keeps state in a JSON file under `data/` saves by
*load → merge → write*. Read with `try { JSON.parse(...) } catch { return
DEFAULTS }`, a damaged or unreadable file comes back as "nothing saved", and the
very next save writes the defaults over the user's data — appearance, provider
and API key, every tool override, skill usage counts (which the Curator uses to
retire skills), the assistant's memory, a whole conversation. That shape was
found in more than a dozen modules.

Read JSON state through `src/os/json-file.ts` — `readJsonFile(file, label)`
returns `undefined` only for a file that does not exist and throws, naming the
file, for anything else; `parseJson(raw, label)` for text read some other way
(the VFS). Never write the try/catch again (`tests/os/json-file.test.ts`,
`tests/os/damaged-state-files.test.ts`).

## An allow-list names what it permits; nothing named is nothing permitted

Every agent capability list — `tools`, `deferredTools`, `skills`, `mcp` —
permits exactly the ids it names, and an absent or empty list permits **nothing**,
for BOS's own agents, items' agents and ephemeral ones alike (072). Read a list
only through `listPermits` / `filterPermitted` (`src/lib/agent/agent-permissions.ts`,
framework-free, so the server and Settings' grids cannot disagree).

Before 072 "empty" had four readings: none for tools, *all* for skills, *all* for a
BOS agent's MCP servers but none for an item's. Fourteen agents carried every
library skill in their prompt — 36 of them BMAD's — because nobody had chosen any;
Settings could not express "no skills" at all (unchecking the last one saved `[]`,
which read back as all); and a reader had to ask who owned an agent before it
knew what its file meant. A default that grants is a choice the user never made.
When something should be available by default, write the ids into the list
(`createSubAgent` writes every tool explicitly) — never read an absent list as them
(`tests/agent/one-allowlist-rule.test.ts`, `tests/agent/no-old-allowlist-rule.test.ts`).

The rule is not only for capability lists. Who may reach an agent from outside
is an allow-list too: the Telegram bot's auto-reply answers only the user and
chat ids its config names, and an empty list answers nobody — before it, any
stranger who found the bot's @username ran the configured agent
(`services/telegram/allowlist.ts`, `tests/integrations/telegram-agent-allowlist.test.ts`).

## A `catch` names what it expects

`catch { return fallback }` gives the expected "no" for every failure: a JSON
parse error, a permission error and a disk error all read as "absent". So a
`catch` that never binds its error is a lint error, alongside the empty catch
and the parameterless `.catch(() => x)` (`eslint.config.mjs`). Bind the error,
test for the one condition you expect, and let everything else propagate — or,
when continuing is a deliberate containment decision, log the error with its
cause and say so in a comment.

The common expected answers each have one helper; use it rather than writing the
narrowing again:

| Question | Helper | The only "no" |
|---|---|---|
| Is there a JSON state file? | `readJsonFile` / `parseJson` (`src/os/json-file.ts`) | the file does not exist |
| Does this path exist? | `pathExists` (`src/os/path-exists.ts`; Supervisor: `tools/supervisor/lib/fsutil.mjs`) | `ENOENT` / `ENOTDIR` |
| Is this text JSON? | `parseJsonOrUndefined` (`src/lib/safe-parse.ts`) | `SyntaxError` |
| Is this a URL? | `parseUrlOrNull` | `TypeError` |
| Can JSON represent this? | `stringifyOrString` | `TypeError` (a cycle, a BigInt) |
| Is the request body JSON? | `readJsonBody` (`src/lib/http/json-body.ts`) → 400 | `SyntaxError` |
| Did the browser keep this preference? | `readLocal` / `writeLocal` (`src/lib/browser-storage.ts`) | a `DOMException` (storage disabled or full) |

Two shapes are worth recognising. **An optimistic UI hides failed saves**: when a
change is drawn before it is persisted, the save's failure is the only sign it
did not stick, so it must reach the screen (the conversation store's `error`,
shown by `ConversationPanel`). **A settings read must not fail into defaults**: a
tab that reads "could not load" as "nothing stored" draws its defaults as the
user's settings, and its next save writes them over the real ones — Dev Harness,
Build Studio and five more tabs did. A tab reads and writes its namespace through
`readConfigNamespace` / `writeConfigNamespace` (`src/lib/config/client.ts`), which
treat a refused request, an unlisted namespace and unreadable stored settings
(`loadError`) as errors; the tab then says why and draws no form. A tab that
saves as the user edits uses `useAutoSave`, whose queue (`src/lib/save-queue.ts`)
merges the field patches waiting behind a running save — it used to keep only
the last — and keeps patches for different things apart (`keyOf`). And **a guard read must not fail open**: a
concurrent‑op check that reads "could not tell" as "nothing in flight" starts
exactly the parallel run it exists to prevent (`activeEscalationFor` in
`src/lib/gitops/reconcile.ts`).

## A component inside a collapsed accordion does not run — put anything that fetches outside one

Tool-card sections render `{open && children}` and default to closed, so a
component placed there is not merely hidden, it is **unmounted**: no effects, no
fetches, no subscriptions. An MCP app rendered from the Output section therefore
never requested its own document, and the failure looked exactly like a broken
remote server — correct data on the wire, nothing in the server's log.

If a component has a side effect that the feature depends on, it belongs outside
the collapse. "Hidden" and "not rendered" are different, and only one of them
still does its work.

The deeper mistake there was choosing the surface by *provenance* rather than by
*role*. A thing arrived via a tool call, so it went in the tool card — but an MCP
app, like a generated image, IS the answer, and answers belong in the message
body. Ask what the artifact is to the user, not which machinery produced it.

## Streaming events live outside React

Card‑collapse timers live in a **module‑level** store (`card-collapse.ts`), not in
components, because the chat remounts cards while streaming and would clear
per‑component timers. Sub‑agent/workflow progress streams as **NDJSON** so it
appears live, not batched at the end (`subagent-events.ts`, the run routes).

## Never resume an in-flight turn

`loadConversationMessages` makes a mid‑run tail inert (`sanitizeLoadedMessages`:
it drops a trailing assistant turn whose tool calls were never answered, then
closes a trailing tool result with a settled note — history is kept, never
trimmed away); `saveConversationMessages` refuses to overwrite a non‑empty thread
with an empty snapshot. Guarded by `no-uncommanded-run.spec.ts`. Don't bypass these.

**…but only for a tail that is actually stale.** The loop persists after every
step, so a conversation with a LIVE run is mid‑run too, and treating it as
interrupted put a fake "the previous turn was interrupted" message into a running
chat whenever the user switched to it. The sanitize is therefore run‑aware:
`loadConversationMessagesForViewer` (what `GET …/messages` serves a browser)
passes `{ runActive }` from `runManager().activeFor(conversationId)` and skips the
rewrite while the run is going — the viewer attaches to the run's event stream
instead. `loadConversationMessages` keeps the unconditional behaviour for every
MODEL‑facing read (the loop, plugins, the scratchpad), where an unanswered tool
call is a malformed request. Guarded by `tests/assistant/sanitize-run-active.test.ts`
and `e2e/049-concurrent-conversation-switch.spec.ts`.

## Reasoning models need token headroom

Always pass the **configured** `maxTokens` to LLM calls — never a tiny hardcoded
cap. Reasoning models spend output tokens on hidden thought first. Surface
`reasoning_content`/`<think>` as a "thinking" stream.

And every call **streams**, through the one model call (`src/lib/agent/model-call/`,
spec 056). A non-streamed request fails in two ways that look like provider
problems: the Anthropic SDK refuses one whose `max_tokens` exceeds 21,333 before
sending it (BOS's default is 65,535), and Node's fetch gives up after 300 s without
response headers, which a non-streamed generation sends only when it is done. A
reply cut at the budget in its text is continued, not returned truncated; an
answer of reasoning only is a named failure — reasoning is never used as the
answer. Never build a provider client anywhere else
(`tests/agent/one-model-path.test.ts`).

## Secrets stay server-side

Provider key lives in `data/provider.json`, **masked** in `/api/agent/provider` and
`/api/config`; OpenAI calls go through the in‑app proxy so the key never reaches the
browser. Mark new sensitive fields `secret: true` (an item panel's or a service
manifest's `secretFields`) — that one declaration masks the
value in every API and tool answer and redacts it from the log wherever it appears,
under any key (`RedactingLogSink`, `src/lib/config/secret-values.ts`). A store of
settings that is not the config store or `provider.json` calls
`secretValuesChanged()` after a write, or the log keeps redacting the old value only.
A new store of secrets outside the config registry gets a reader of its values and
an entry in `heldSources` (`src/lib/config/secret-values.ts`), stamped by its file.

## Data into a page a route writes by hand goes through `src/lib/http/html.ts`

A route that answers HTML itself (the OAuth callback pages, the app page's
inlined storage snapshot, the proxy's runtime shim) puts text in through
`escapeHtml` and data into an inline `<script>` through `jsonForInlineScript` —
never `JSON.stringify` alone. The HTML parser ends a script at the first
`</script>` whatever JavaScript thinks of it, so both OAuth callbacks, which
inlined the provider's `?error=` with `JSON.stringify`, ran any script a link
put there on BOS's origin. A page with nothing to load also sends a CSP whose
`script-src` is a per-response nonce (`oauthCallbackPage`,
`src/lib/integrations/oauth/callback-page.ts`), and a popup posts its result to
BOS's own origin, never `'*'` (`tests/integrations/oauth-callback-pages.test.ts`).

## A run on text a stranger wrote gets the tools its CALLER chose

An agent whose task carries text the user did not write — a GitLab issue or
comment, anything a webhook delivers — runs on someone else's words. Its prompt
saying "this is data" is not a boundary, and neither is the model's reading of
whether a comment "approves". So the caller that starts such a run sets its
tool ceiling (`runSubAgent`'s `toolPolicy`: the agent's allow-list ∩ what the
caller allows, plus a per-call veto — enforced by the agent loop and inherited
by every delegation the run makes), and anything that widens it — GitLab
triage's approval — is decided in code from facts the author cannot forge (the
verified delivery's author, an exact command), before the run. The GitLab
Issue Agent held a shell, memory, the web and a browser on every issue, and a
stranger's "approved" started a branch and a BOS-source delegation
(`tests/integrations/gitlab-triage-approval.test.ts`). Who may approve is
integration state, not a config namespace the assistant can write. A spec
reconciliation's reviewer reads a branch's diff — text whoever changed the branch
wrote — so it runs under a read-only ceiling (`src/lib/specs/reconcile/run-tools.ts`):
its agent file grants `file_write` and `app_spec_write`, and once only its
prompt said "write no file" (`tests/specs/spec-reconcile-security.test.ts`).

## Development is Claude-only

No coding with the local model. For a **non‑dev** task on a Claude agent, ask
permission first (`requestClaudeAgentPermission`). If the harness is unavailable,
say so — don't silently fall back.

## Graceful degradation

MCP servers, browser automation, and Playwright **degrade** when unavailable
(no tools rather than hard errors). Preserve this — gate features on capability
probes (`detectPlaywright`, MCP probes, `supervisorEnabled`).

## Prefer existing layers over new ones

Three storage layers exist for a reason (source / DataFS `data/` / GitFS `apps/`).
Pick the right one; don't invent a fourth path. Memory vs. skills is a real
distinction — *who/what* vs *how*. Don't add a third knowledge store.

## There is exactly ONE instrumentation file: `src/instrumentation.ts`

Next.js calls exactly one function at server boot: the `register()` exported
from the file literally named `instrumentation.ts`. Two traps follow, and BOS
has fallen into both.

**Trap 1 — sibling files are not discovered.** `instrumentation.node.ts`
existing next to it, exporting its own `register()`, changes nothing. A Jul 22
commit renamed `src/instrumentation.ts` → `src/instrumentation.node.ts` and
thereby disabled the whole boot sequence (`ensureRepo` of the local marketplace,
`serviceRegistry().initialize()`, `serviceManager().startAll()`, the scheduler
daemon). No error, no warning; the local marketplace's directory didn't even exist
on disk.

**Trap 2 — root and `src/` both count, and one silently wins.** Next resolves
the hook from EITHER `<root>/instrumentation.ts` OR `<root>/src/instrumentation.ts`.
A Jul 28 commit added a root-level one to load BOS plugins, which displaced
`src/instrumentation.ts` and killed the same boot sequence a second time, in
both dev and production. Which file wins is not even stable between machines.

Therefore: **keep all boot logic in `src/instrumentation.ts` itself.** Do not
create a root `instrumentation.ts`, and do not split Node-only logic into a
sibling module — the Edge-bundle rationale for splitting does not apply here
anyway (BOS has no Edge surface: zero `runtime = "edge"`, and its one proxy,
`src/proxy.ts`, runs in Node — Next 16's default for a proxy). Gate the whole body on
`process.env.NEXT_RUNTIME === "nodejs"` instead.

Boot logic is an ordered list of **steps** run by `runBootSteps`
(`src/lib/boot/run-steps.ts`). Each step is contained: its failure is logged with
the cause (component `boot`, so it shows in the Logs app), every independent later
step still runs, and a step that needs a failed one declares it in `after` and is
skipped with the reason. Do not wrap new boot logic in its own try/catch, and do
not put it outside the list: the boot used to be one `try` around everything, so a
throw from any step that lacked its own catch silently skipped every step after it
(`tests/boot/run-boot-steps.test.ts`).

After adding or changing boot-time logic, **verify it actually ran** — check
`data/logs/timeline-*.jsonl` for the components you expect (e.g.
`services.registry` logging `initialized`), or check a file/directory it
creates. Don't trust that the code exists.

## `globalThis` singletons dedup within a process, never across processes

BOS runs SEVERAL Node server processes over one data root: the Supervisor keeps
a BASE alive plus a PREVIEW while a feature branch is previewed, and `next dev`
adds more. `register()` in `src/instrumentation.ts` runs in every one of them.

So a `globalThis.__somethingStarted` flag — the right tool for Turbopack's
separate module graphs — buys nothing here, and neither does a module-level
`Set`. The scheduler shipped with both (`globalThis.__bosSchedulerState`, an
in-memory `runningJobIds`) and consequently ran one daemon per process: a single
due job fired N times, which turned the non-idempotent "Daily Review" job into N
concurrent agent runs (3-5x runtime, ~1M-token context errors) while idempotent
jobs hid the problem entirely.

Any boot-time singleton that owns a *shared resource* therefore needs a
filesystem lock, not a process-local flag — and the lock must be:

- **atomic**, i.e. a single `fs.link()`/`O_EXCL` create. A read-then-write
  ("no lock? then write one") loses the race by construction: every process
  reads "free" before any of them writes.
- **rooted in `BOS_CANONICAL_DATA`** when the contenders may be a base and a
  preview — they have DIFFERENT `BOS_DATA_DIR`s (a preview runs on a throwaway
  clone) and only canonical data is shared container-wide.
- **reclaimable**, via owner PID liveness plus a heartbeat, or a crashed owner
  wedges the subsystem until someone restarts the container.

See [Scheduler concurrency](automation/scheduler-concurrency.md) for the
implementation (`src/lib/scheduler/lock.ts`).

**The per-conversation write queue is the in-process half of this rule.**
`enqueuePerKey` (`src/lib/agent/write-queue.ts`) keeps its chains on
`globalThis.__bosWriteQueueChains`, so every module graph in a process —
`instrumentation.ts` and each route handler — queues on the same chains. It was
a module-level `Map`, and a run started from instrumentation (conflict-session
recovery) then wrote the same conversation file as a route handler with no
ordering between them (055 D-4). It does **not** span processes, and the queue
is only half the answer: conversations live in canonical data
(`vfs/Documents/Chats`, `CANONICAL_SUBPATHS` in `src/os/vfs.ts`), which a BASE
and a PREVIEW both write. The other half is the **cross-process lock**
(063): every read-modify-write in `conversation-store.ts` and `sidecar.ts`
runs inside `withConversationLock`, taken *inside* the queue, so a process
contends once rather than once per caller.

**A lock does not make a read-modify-write safe if the read and the write are
two separate calls.** The store's own functions are self-contained and are
therefore covered; the AGENT LOOP is not — it loads the transcript when a run
starts and saves its whole in-memory array at every step, so a rating written
in between is erased by its next save no matter who holds what lock. That case
is answered by the **run lease**, not by the write lock: a run claims
`conversations/<id>.run` for its lifetime, and another process asking for a
safety decision calls `conversationRunActive` and refuses, naming the holder.
`runManager().activeInThisProcess` is named for what it can actually answer —
a local "no run here" is only ever optimistic.

**A registry one module graph fills and another reads is the same mistake.**
The scheduler's `internal` job refs (`src/lib/agent/memory/internal-handler.ts`)
lived in a module-level `Map`. Instrumentation registered the Diagnostician's
ref at boot, and its dispatcher is the one the daemon runs. The memory plugin
was activated from a route handler and registered the memory loops in the other
graph's `Map`, so the daemon logged `No internal handler registered for ref
"memory.fast-loop"` every tick and the memory loops never ran. The table is on
`globalThis.__bosInternalJobRefs` now
(`tests/scheduler/internal-refs-across-instances.test.ts`).

## Turbopack breaks `new Worker(dynamicPath)` and `fork(dynamicPath)` — tests won't catch it

`next dev`'s Turbopack bundler intercepts every literal `new Worker(...)` call
site and tries to statically resolve its first argument as a bundlable module.
For a path computed at runtime (e.g. a user-installed service's entry script,
entirely outside the bundle — see [Service Daemons](apps/services.md)), this
fails at runtime with `Cannot find module 'unknown'`, even though the exact
same path works fine via plain Node. Unlike `import()`/`require()`, this is
**not** suppressible with `/* webpackIgnore */` / `/* turbopackIgnore */`
comments. The fix is to build the constructor call from a string via `new
Function(...)` so the literal `new Worker(` text never appears in the source
for Turbopack's parser to see (`ServiceManager.ts`'s `createNodeWorker`).
**Critically: the Playwright unit test suite runs in plain Node and never
touches Turbopack**, so 120 passing tests gave zero signal that this was
broken — it only surfaced by actually running `npm run dev` and hitting the
real HTTP endpoint. Any code path involving `new Worker(...)`, dynamic
`import()`, or similar bundler-sensitive constructs needs a live `npm run dev`
smoke test, not just unit tests, before you trust it.

`fork(dynamicPath)` is the same trap with the opposite symptom: `next dev`
accepts it, and `next build` fails with "server relative imports are not
implemented yet" (Next 16.2.9). `/* turbopackIgnore */` does not help there
either, and the remedy is the same `new Function` construction
(`forkHelper` in `src/lib/process/connection.ts`). Neither unit tests nor
`next dev` see this one; the gate is a production build: `npm run e2e:rig --
run --prod` (the `--` first: npm takes a bare `--prod` as its own flag).

## Turbopack walks the whole project root — nothing under it may hold a link it cannot resolve

`next build` references the **project root** whenever a module calls `fs` with
a path it cannot resolve at build time — `fs.readdir(dir)`, `fs.access(p)` with
a run-time argument — and walks everything under it: `data/`,
`bos-data-clones/`, the external `specs/` links, gitignored or not. A symlink
there that does not resolve, or that leaves `turbopack.root`, is a **FATAL
panic**, not an issue: `ignoreIssue` does not cover it, and
`outputFileTracingExcludes` does not stop the walk (tried, 2026-10-29). Which
module the panic names is just the first one that reached the bad link —
`seed.ts`, `run-tests.ts`, `git-ops.ts` — so "fixing" that module only moves it.
Making `process.cwd()` opaque to the analyser does not help either: an
unresolvable argument is exactly what makes it reference the root.

So the rule is about the TREE, not the code: **runtime state under the checkout
must never hold an unresolvable link.** A link leaving the checkout needs
`BOS_TURBOPACK_ROOT` widened to contain its target (next.config.ts); a link
that resolves to nothing must not exist. The data clones broke the second half —
`cp -a` turned the data dir's relative links into dangling ones one level
deeper — and the Supervisor now keeps them faithful
([DataFS](self-modification/data-isolation-datafs.md), "A clone keeps its
source's links pointing where they pointed"). Marketplace updates can also
retire installed skills. Refresh and Supervisor startup discard the derived
links when the installed item's bundled skill no longer exists; startup checks
both canonical data and preview clones before building. The unit tests' scratch dirs
are under the root too, which is why the unit run fails on anything a test
leaves there ([testing](testing.md), "…and leaves nothing in it"). Unit tests
and `next dev` never see the panic itself; the gate is a production build, run on a tree that has the runtime
state in it. Build in a worktree under a memory cap (`systemd-run --user
--scope -p MemoryMax=…`) when the machine also serves a model: a build peaks
near 15 GiB.

## Next's SWC dropped the space before a JSX text that holds an entity

Next 16.2.9's SWC dropped the **leading space** of a JSX text child when that text
held an HTML entity (`&apos;`, `&mdash;`, …) and its element spanned several lines
— esbuild and Babel kept it, and so did SWC on one line or without the entity.
Next 16.4.2's SWC keeps it; the guard below stays, because a compiler regression
here is invisible in review:

```tsx
<p>
  Never edit <span>{rel}</span> itself, … today&apos;s defaults …
</p>
// renders "…rel.mditself, …"
```

Three texts in BOS rendered with two words run together this way ("Its item
Story Boxwas uninstalled", "embeddingsendpoint powers…") and no review could see
it; the `{" "}` written before such texts then is harmless and stays the idiom. `tests/config/jsx-text-spaces.test.ts`
compiles every `.tsx` under `src/` with Next's own SWC and with esbuild and fails
on a text the two disagree about — the same lesson as the Worker one below: a
compiler's behaviour is only seen by running that compiler. It compares what the
literals *say*, so esbuild runs with `charset: "utf8"`: by default it writes `—`
as `\u2014` where SWC writes it as is, and every text with a non-ASCII character
in it went unchecked until thirteen more were found that way.

## Spawning a process from BOS's server costs ~250–300 ms — start it through `@/lib/process`

BOS's server is a Next process of 5–10 GB (the Supervisor runs one in
production too). Node starts a child by forking the process that asks, and the
fork copies that process's page tables, synchronously: measured on the e2e rig,
**289 ms mean over 2,139 spawns**, during which the server serves nothing.
`git branch --list` costs 3 ms from a shell.

**Start every process through `@/lib/process`** (`execFile`, `start`,
`runOnServerExit`; spec 058). Each call is run by a small helper process the
server forked once, which forks in ~1–4 ms. `execFile` there *is* Node's
`execFile`, so results and errors are what Node gives, plus one more failure
(`ProcessHelperError`, code `ERR_PROCESS_HELPER`) when the helper itself
fails. Lint (`bos-lint/no-direct-child-process`) refuses `child_process`, and the
MCP SDK's `StdioClientTransport`, anywhere else in `src/`. Use
`BosStdioClientTransport` for MCP stdio servers.
`tests/benchmarks/spawn-helper.test.ts` (`npm run test:bench`) shows the gap at
~2 GB resident: 96 ms direct against 2 ms through the helper.

**Next.js's own forks were the other half, in `next dev`.** Every request to a
dynamic route (`[id]`, `[...slug]`: most of BOS's API and every app iframe)
revalidates that route's static paths in the background, and Next starts a
fresh jest-worker for each revalidation (`getStaticPathsWorker`, "we don't
re-use workers"). As a child process, that is a fork of the whole dev server,
250–550 ms inside the request: 333 forks and 100 s in one e2e run.
`next.config.ts` puts jest-worker on worker threads for `next dev` only
(`experimental.workerThreads`, keyed on `PHASE_DEVELOPMENT_SERVER`, so
`next build` is unchanged), and the same run counted 0. e2e/058 holds it: a
spaced request to a dynamic route must not take longer than a static one.

The helper does not make a spawn free, so the older advice still stands.
Before it, Build Studio's tree asked git two questions per store on every load
and took 2 s for two stores with no draft branch at all, up to 15 s under
load. Measure inside the server before trusting a shell timing (the
unit suite runs in a small process and never sees it), and answer the common
case without a spawn: branches and the current branch come from git's own ref
files (`src/lib/gitfs/refs.ts`, held to git's answer by
`tests/specs/git-refs-on-disk.test.ts`), and git runs only for real work.

## A refetch keeps only the newest answer

A component that fetches again — a refresh, a branch switch, an effect that runs
twice under dev's StrictMode — can have two of the same request in flight, and the
network does not keep them in order. Build Studio fetched its tree on mount without
a branch and again with one; when the mount's answer landed last, it put back the
branchless tree and the badge said "not on this branch". Begin each request with
`newestRequest()` (`src/lib/newest-request.ts`) and apply an answer only while
`isNewest()` holds. The reproduction holds the older answers until the newer one is
on screen (`e2e/037-project-layer.spec.ts`, "an older tree answer…") — a race a
test merely hopes to hit is not a test.

## A request during the cold start's instrumentation compile can break every route handler

Seen with Next 16.2.9 / Turbopack dev, before 057 too (`claude`: 3 of 12 cold
starts): a request that reaches `next dev` while it is still compiling
`src/instrumentation.ts`'s import graph can leave the process answering the
app's not-found page for **every route handler** (`/api/**`, `/apps/[...slug]`),
while pages render — until any file changes. Without the instrumentation file it
never happened (0 of 12); with it present and running no boot step at all, it
still did. The Supervisor polls `/api/health` from the first moment, so a rig or
Supervisor start can fail with "base dev server failed to become healthy" and a
log of `GET /api/health 404`. Upstream; not fixed here. A rig that fails to
start now tears itself down and prints the Supervisor's log tail.

## Opaque-origin sandboxed apps can't `fetch()` BOS APIs directly

A `marketplace`-origin installed app (see [Apps guide §Trust tiers](guides/apps.md#trust-tiers-the-sdk--sandbox-028))
runs in an iframe sandboxed **without** `allow-same-origin`, so the browser
gives it a unique opaque origin (`Origin: null`). A direct `fetch("/api/...")`
from inside it is therefore cross-origin, and since BOS's own API routes
intentionally set no CORS headers (opening them up would let any origin read
or mutate BOS state), the request fails with a generic, unhelpful
`NetworkError` — no CORS error message, just "could not reach" whatever you
fetched. This is exactly the failure mode the Terminal app hit once installed
as a real app (it worked fine opened via `window.open()`, which isn't
sandboxed). The fix is never "open CORS" — route the call through the
`window.__bos` postMessage broker (`IframeApp.tsx`, gated by an `AppCapability`
the user must explicitly grant in Settings → Apps; the stateless calls are
`dispatch()` in `src/components/apps/broker-dispatch.ts`), the same pattern
`fs`/`settings`/`storage` already use. Adding a broker method **under a
brand-new capability** means touching **three** places that must all agree:
`APP_CAPABILITIES` in `src/os/types.ts` (the server-side `VALID_CAPS` allowlist in
`src/app/api/apps/[id]/capabilities/route.ts` is derived from it — a hand-written
copy silently dropped any capability it lacked, with no error), the checkbox list
in `AppsTab.tsx`, and the `CAP_FOR_METHOD` entry in
`src/components/apps/capability-gate.ts` (`IframeApp`'s gate, moved out of the
component so it is tested) with its dispatch case (or its broker), plus the client
wrapper in `src/lib/iframe-sdk/index.ts`. A capability that is a stronger trust
grant — one the app must ask for in its own `app.json` before the user can grant
it — is also added to `DECLARATION_GATED_CAPABILITIES` beside the list
(`assistant`, `plugin`, `voice`); the capabilities route and `AppsTab` both read
that one set, and neither keeps a copy (057 FR-021). When a PARAMETER of an
existing method needs a further capability (`assistant:start-run` with
`speak: true` needs `voice`, 061), that rule goes in `missingCapability` beside the
table — the one place the gate is decided. A method that only SHOWS a BOS page or a window
of the app ITSELF and reads or changes nothing else (`settings:open`, 068 C-4;
`window:open`/`window:state`, 069) needs no capability at all: it is named in
`UNGATED_METHODS` beside the table — the gate's one exception, kept as a set so
it cannot grow by accident (a `window:open` with a `title` still needs
`window:title`, a parameter rule in `missingCapability`). A new method that reuses an **existing**
capability only needs the last two (`services.status`/`services.call` were added
this way, both under `services:read` alongside the pre-existing
`services.getConfig` — see docs/dev/apps/services.md §14). **A broker method
that names another item takes the app's own id only** — the app id is the
parent's, and `plugin:*` (`assertOwnItem`) and `services:*` (`ownServiceId`)
both refuse any other: a capability grant is for the app's own item, never a
key to every item's. **A broker call that
builds a URL from the app's input goes through `confineUrl`**
(`src/components/apps/confine-url.ts`): the parent's fetch is same-origin, so a
path the app can steer — `../../../api/marketplace`, or `%2e%2e`, which URL
parsing treats as `..` — is BOS calling any of its own routes and passes every
same-origin guard. It is judged on the resolved URL; `plugin:call` and
`services:call` both use it (057 M1).
Also: `src/app/__bos/sdk.js/route.ts`
is dead code (a Next "private folder" path that never registers as a route —
see its own comment) — the SDK actually served/inlined comes from
`src/lib/iframe-sdk/index.ts` via `src/app/api/iframe-sdk/route.ts` and the
`/apps/[...slug]` route's esbuild inlining. Don't edit the dead copy.

One capability breaks the request/response shape, and it's instructive:
`assistant` (040) relays a *stream*, and an NDJSON `ReadableStream` cannot cross
`postMessage`. The answer is not a WebSocket, a new route, or a service — it's to
notice that the **parent frame already has a same-origin fetch context**, so it
can own the reader loop and push each parsed event into the child as an
unsolicited `{__bos_event, runId, event}` message, with a bounded per-run buffer
so a reconnecting child can resume from its own cursor. When a broker method
needs more than a single round-trip, put the state in a module-level registry
next to `IframeApp` rather than reaching for new infrastructure. See
[the assistant broker](assistant/assistant-broker.md); the plugin broker
(`plugin-broker.ts`, an app's own plugin's events) is the second module of that
shape ([Item plugins](plugins/item-plugins.md#7-events--sdkeventsemit)).

**A WebSocket is the trap in this rule, because it is NOT blocked.** CORS does
not apply to a WebSocket, so `new WebSocket(...)` from an opaque-origin frame
connects — on a plain dev box. What it loses is the user's session: the frame
is cross-site to BOS, so the browser sends the handshake without the
`SameSite=Lax` `bos_session` cookie, and behind Bastion that upgrade is refused
with a 401. Chrome's only report is `failed: HTTP Authentication failed; no
valid credentials available`, with no status in DevTools. Terminal shipped this
way and worked everywhere except the one deployment that authenticates
(2026-10-15). The socket must be opened by the parent frame —
`window.__bos.services.connect(id)` (`service-socket-broker.ts`, under
`services:read`), which returns a WebSocket-shaped handle and relays frames
over the broker. The lesson generalizes to any credentialed request a sandboxed
frame makes: "it connected" is not "it was authenticated", and only a
deployment with a real front door can tell them apart.

**A test double must be as strict as the platform it stands in for.** The
broker closed a window's sockets with code 1001; a browser refuses that from a
script (`InvalidAccessError` — only 1000 and 3000-4999 are allowed), and the throw
landed in IframeApp's unmount and crashed the page on every Terminal close. The
broker's tests passed, because their fake socket accepted any code. Node's own
`WebSocket` implements the same WHATWG contract — use it against a local `ws`
server (`tests/apps/service-socket-close-codes.test.ts`), or make the fake throw
what the real one throws.

## Another origin's writes are refused once, in the proxy — and the proxy runs only for them

An opaque-origin app cannot READ a BOS API response, but it can still WRITE: a
no-CORS `fetch(url, { method: "POST", mode: "no-cors", body })` is a "simple"
request (`text/plain`, no preflight), the browser sends it, and the handler runs
— its response is merely unreadable. So could any web page the user visits.
Until `src/proxy.ts`, the guard that refuses such a request
(`isSameOriginRequest`, `src/lib/http/same-origin.ts`) sat in three routes;
every other one — another app's storage, a VFS write or delete, an assistant
run, a marketplace install with `trust: true` — served it. Only a BOS without
Bastion was exposed (Bastion's session cookie is `SameSite=Lax`, so it is not
sent cross-site), which is exactly a dev box or a LAN install.

Now every non-GET/HEAD/OPTIONS `/api/**` request passes the one guard in the
proxy, and a route never repeats it. Its policy is unchanged: BOS's own page
(`same-origin`), a user's navigation (`none`) and a caller that is not a
browser (no `Sec-Fetch-Site` — the Supervisor's calls into base, Bastion's
headless clients, webhooks, curl) pass; `same-site` and `cross-site` get 403. A
route that must refuse a cross-site READ too (the plugin-event stream, a plugin
route) still asks `isSameOriginRequest` itself.

**The proxy's matcher is part of the fix, not an optimisation.** Next buffers
the body of every request its proxy runs for, and TRUNCATES it at 10 MB
(`proxyClientMaxBodySize`) with only a console warning — so a proxy matched for
all of `/api` would silently cut BOS's own uploads short. The matcher therefore
selects only what the guard refuses (`sec-fetch-site` present, not
`same-origin`/`none`); it must be a literal Next reads statically, so it
restates the guard's header test, and `tests/http/cross-site-writes.test.ts`
holds the two equal value by value, and the matcher to every state-changing
route, using Next's own matcher (`unstable_doesMiddlewareMatch`).

## What BOS serves but did not write is sandboxed by the server — a frame is not enough

`allow-same-origin` on a frame whose URL is BOS's own origin is **no sandbox**:
the page is BOS, with every `/api` route, `parent.document` and BOS's storage,
and `src/proxy.ts`'s cross-site guard sees its requests as `same-origin`. The
Browser app framed every internet page that way (002-browser-app FR-008). And a
frame's `sandbox` attribute protects only that frame: the same URL opened from a
link, a typed address or a new tab has no frame at all.

So a route that serves content BOS did not write, at BOS's origin, sends the
sandbox itself — `Content-Security-Policy: sandbox <tokens>` plus `nosniff`, on
**every** answer, from the one list in `src/os/app-sandbox.ts` that the frame
reads too (`sandboxedDocumentHeaders`, `INERT_CONTENT_HEADERS`):

| Route | What it serves | Header |
|---|---|---|
| `/apps/<id>/…`, `/api/plugin/<id>/…`, `/api/services/<id>/config-app` | a third-party item's page | `itemPageHeaders` (marketplace items only) |
| `/api/proxy/…` | an internet page (the Browser) | `sandbox UNTRUSTED_APP_SANDBOX` |
| `/api/fs/raw`, `/api/fs/raw/<path>` | a file from the user's VFS | `sandbox FILE_DOCUMENT_SANDBOX` (Web View's frame tokens) |
| `/__supervisor/services/<id>/…` (Supervisor) | a service's own HTTP answers | `sandbox UNTRUSTED_APP_SANDBOX`, a copy in `service-sandbox.mjs` held equal by a test |
| `/api/docs/asset/…` | an item's documentation asset | `INERT_CONTENT_HEADERS` |
| `/api/media-proxy` | media from another host (Web View) | `INERT_CONTENT_HEADERS`; only image (not SVG), video, audio; only BOS's own pages |

**An opaque origin carries no session cookie.** Measured in Chrome
(2026-11-30): a document with an opaque origin — a frame without
`allow-same-origin`, or a CSP sandbox — sends no `SameSite=Lax` cookie for its
images, styles, scripts, fetches or the links it follows (`Sec-Fetch-Site:
cross-site`, `Origin: null`). The frame's first document is requested by BOS's
own page and does carry it. Behind the Bastion (`bos_session` is `SameSite=Lax`)
everything after that first document is a 401: a dev box never shows it. Its
module scripts, fetches and fonts are CORS requests, too: a route that must
answer them says so (the Browser's proxy sends `Access-Control-Allow-Origin: *`,
never with credentials — it holds nothing of the user's).

## A frame's launch state that must change without a reload lives in `window.name`, not its URL

BOS hands an iframe app its OS launch shapes on the frame's URL (`bosEvent*`,
`bosFile*`): small, and fixed for the window's life. A keyed window's params
(069) are neither. In the URL they would (1) reload the app whenever they change
— the `src` is the URL, and FR-005 forbids the reload; (2) overflow Node's 16 KB
request-header limit once 16 KB of JSON is escaped into a query, on the way
through the Supervisor and Bastion; and (3) live in the app's own history, where
a `pushState` route drops them and the next reload loses the key.

The frame's `window.name` has none of those problems: the parent seeds it from
the iframe's `name` attribute when the frame is created, the frame reads it
synchronously in any origin (opaque included), it survives the frame's reloads
and navigations, and it is never sent anywhere. The parent cannot update it
later in Chrome (a changed `name` attribute is not passed into an attached
frame), so the frame keeps it current itself: the SDK writes each newer set the
parent pushes back into `window.name`, and on install asks the parent once
(`window:state`) for anything pushed while it was still loading. Pinned in a
real opaque-origin frame by `e2e/069-app-opens-own-window.spec.ts` (reuse
without a reload, a reload with the latest params).

## An app with zero granted capabilities gets no broker responses — calls hang, they don't reject

`IframeApp.tsx`'s message listener used to skip registering itself entirely
when `capSet.size === 0` ("no grants — nothing to do"). That's wrong for any
app that calls `window.__bos` unconditionally and expects a clean rejection
if the capability isn't granted (Terminal does exactly this, to read its own
service's port before falling back). With the listener never registered,
`window.parent.postMessage(...)` goes into the void — the SDK call's promise
never resolves **or** rejects, so the app just hangs forever on whatever
"loading" state it started in. This looks exactly like a slow network from
the outside (easy to mistake for the opaque-origin `NetworkError` above) but
is actually "waiting on a response that will never come." The listener must
always be registered; a zero-capability app should still get an immediate
`Capability "X" not granted` rejection, same as a capability-having app
calling an ungranted method. Verified live with Playwright + real Chrome
(`channel: "chrome"`, since bundled Chromium isn't downloaded in this
environment) driving the actual desktop UI — not just curl against the API.

## The user's marketplaces are found by listing a folder — and no id is special

Every marketplace the user can write to is a git repository under
`dataDir()/user-marketplaces/<id>/` (071), and **the folder is the registration**.
Ask the one resolver, `src/lib/marketplace/writable.ts` (`listWritableMarketplaces`,
`marketplaceOfItem`, `marketplaceChoices`); the Supervisor's twin is
`tools/supervisor/lib/marketplaces.mjs`, and both are held to one fixture. Never
hardcode a marketplace path or id: before 071 the single `data/user-apps` had five
roles — the local marketplace, the trust boundary, the target of every item
write, the home of item spec stores, the one marketplace a branch could couple —
each implemented by its own hardcoded path at its own call site.
`tests/marketplace/no-user-apps-literal.test.ts` now fails on any such literal in
`src/`, `tools/supervisor/` or `seed/`. Three rules replace the hardcoding:

- **Discovery** — list the folder; never keep a second list beside it.
- **Identity** — item ids are unique across the user's marketplaces, so an
  existing item's marketplace is *wherever it lives* (`marketplaceOfItem`). Every
  "which marketplace?" for an existing item is a lookup, never a parameter.
- **The branch carries the choice** — for a NEW item the marketplace is chosen
  once, when its feature branch is created, and recorded on the branch scope
  (`marketplaceId`). Every write on that branch (`itemWriteTarget`,
  `src/lib/devharness/branch-data-root.ts`) and the Supervisor's coupling read it
  from there. No write tool takes a marketplace argument.

Each one is structurally identical to any published marketplace: a root
`marketplace.json` plus items under `items/<id>/`. That equivalence is the point —
the same repository can serve as either, so a maintainer can add a published
marketplace as one of their own and develop apps to share
(`034-user-apps-marketplace-parity`). No code path may assume a different shape for
one of the user's marketplaces than for `dataDir()/marketplace/<id>/`.

Two things follow, and both reverse earlier rules:

**BOS maintains `marketplace.json` — deliberately.** The old rule was "BOS never
writes a generated artifact into this repo". That is replaced by a narrower
guarantee: BOS writes only the manifest, only by **merge**, and only when
something actually changed. A read that finds the manifest consistent leaves the
working tree clean.

**Merge, never regenerate.** A directory scan cannot reproduce curated metadata,
and regenerating would silently strip a real marketplace. Concretely, from the
central marketplace: `lunar-lander`'s entrypoint is `items/lunar-lander/app/dist`
(a scan probing `<id>/app/index.html` finds nothing); `live-avatar` declares
`runtime: "plugin-served"` and a `voiceEngine` facet with an `engineId`; several
items carry `tags`, `icon` and hand-written descriptions that exist *only* in the
manifest. So: add entries for new directories, prune entries whose directory is
gone, and never touch a field you did not author.

Still true from the earlier iteration: BOS does **not** seed example items (the
old additive `copyMissing()` from a seed folder is gone — a seed-file fix never
reached an already-materialized copy), and the uninstall MUST NOT delete an
item's directory. Uninstalling is purely symlink create/remove, exactly as
adopting a spec never deletes anything — it creates a new item in one of the
user's marketplaces. For a runnable example, build one under `items/<id>/` or see
`tests/services/`'s synthetic fixtures.

**Moving item directories means re-pointing symlinks.** Installed state is a set
of *absolute* symlinks (`system/<id>`), in canonical data and in every data clone.
Any change to where items live must re-point every one of them, or every
installed item silently dangles. There is one helper for it, `relinkItems`
(`tools/migrate/071-user-marketplaces.mjs`), used by the 071 migration, by clone
provisioning's retargeting and by an item move's `relink-clones` step — so they
cannot disagree about what "a link into" means.

## Moving an item between marketplaces is the one write that skips the branch — and it has one function

Everything that changes an item lands on a feature branch, previews and promotes.
The single, documented exception is **moving** an item between two of the user's
marketplaces: it changes no code, so the rule that protects code changes does not
apply, and it runs **directly on the live repositories**. It goes through exactly
one lifecycle operation, `moveItem` (`src/system/items/move.ts`), behind
`POST /api/items/move`, the Marketplace app's **Move to…** and the agent's
`app_move` — never through file tools, `git mv`, or an uninstall + install by
hand, because a move has invariants no file operation holds:

- **The target receives before the source loses** — copy (byte for byte, `dist/`
  and dot-files included) and commit the target, then remove and commit the source,
  so the item is never in neither repository.
- **The catalog entry is carried verbatim** — curated fields exist only in the
  manifest (above), so it is moved as raw JSON, never regenerated.
- **Each repository gets one commit touching only `items/<id>` and
  `marketplace.json`** — never `add -A`: the live checkout can hold the user's
  unrelated, uncommitted edits.
- **It is uninstalled and installed again**, so its link, plugin and service
  follow it; its data (`app-data/<id>`) is kept. The Supervisor then relinks the
  data clones (`POST /__supervisor/items/relink`).
- **It is refused while a feature branch is scoped to the item** — that branch's
  change was made against the source and would undo or conflict with the move on
  promote.
- **A failing step stops the move and is reported with every step before it and
  where the item is now.** Nothing is rolled back: the order already guarantees a
  safe state, and a silent undo would hide what happened.

## A service's own port doesn't survive deployment behind a reverse proxy — go through the Supervisor instead

The Terminal service example originally had the browser connect directly to
`ws(s)://<page-hostname>:<bound-port>` — the service's own network port. Real
deployment (`bos.schmopilot.com` on Dokploy) surfaced why this is fragile the
moment BOS isn't accessed as plain `http://localhost:3000`:
1. **Mixed content**: a page loaded over `https://` cannot open a plain
   `ws://` socket at all — the browser blocks it outright ("the operation is
   insecure"), no exceptions. Client code must pick `wss:`/`ws:` based on
   `location.protocol`, never hardcode one.
2. **Reachability**: even after fixing that, `wss://host:<port>` still needs
   that exact port to be (a) exposed by whatever reverse proxy sits in front
   and (b) TLS-terminated for that port specifically — neither of which the
   service itself provides (it's a plain, non-TLS `ws` server). A reverse
   proxy by default only forwards BOS's main app port.

**Fix**: don't expose the service's port at all — proxy its WebSocket through
the port that's already exposed and TLS-terminated. Every Docker deployment of
BOS already runs the **Supervisor** (`tools/supervisor/supervisor.mjs`) owning
the public port, and the Supervisor already had a raw `http.Server` with a
`server.on("upgrade", ...)` handler forwarding Next dev's HMR socket to the
pinned version — the exact primitive needed, just never used for a service's
own socket. Added `proxyServiceUpgrade()`: a new path,
`/__supervisor/services/<id>/ws`, resolves the service's actual bound port
from `<pinned version's dataDir>/system/config/<id>/runtime.json` and forwards the
upgrade there. `GET /api/services/<id>/config` surfaces this as a `wsPath`
field whenever `supervisorEnabled()` is true (checks `BOS_SUPERVISOR_URL` —
`src/lib/devharness/supervisor.ts`); client code should prefer
`${wsScheme}//${location.host}${wsPath}` when `wsPath` is present, falling
back to direct `host:port` when it's absent (plain `npm run dev`, no
Supervisor in front — already works, unaffected). The initial instinct here
was "we need a proxy in the multi-user `bastion/` reverse proxy" — turned out
to be unnecessary: bastion already forwards WebSocket upgrades transparently
(`http-proxy-middleware` with `ws: true`) to the Supervisor's port, so the fix
only needed to happen once, downstream, in the Supervisor itself — **for a
socket that carries the session cookie**, which an opaque-origin app's own
socket does not (see "A WebSocket is the trap in this rule" above; such an app
uses `window.__bos.services.connect(id)`). Any new
service with its own network port should follow this same pattern from the
start.

**Follow-up (a real WebDAV mount build hit this next)**: the WS-only version
of this fix quietly implied "a service that isn't a WebSocket has no
equivalent" — which isn't true, and an agent session burned real effort
inventing a plausible-looking but nonexistent `/services/<id>/` URL for a
plain-HTTP (WebDAV) service rather than checking whether the Supervisor's
pattern generalized. It does: `proxyTo()` (used for the pinned-version
fallback) was already a verb-agnostic raw-HTTP forwarder with no Next.js
involvement, so `proxyServiceHttp()` mirrors `proxyServiceUpgrade()` exactly —
same `runtime.json` port lookup, same `/__supervisor/services/<id>/...`
prefix, just on the plain request path instead of `upgrade`. `GET
/api/services/<id>/config` now also returns `httpPath` alongside `wsPath`.
Full writeup, including the multi-user Basic-auth composition:
[Service Daemons §11](apps/services.md#11-reaching-a-service-from-outside-the-container-read-this-before-designing-any-service-with-its-own-network-port).
The lesson generalizes: a limitation documented for one transport (WS) is not
evidence the same fix doesn't apply to another (HTTP) — check the underlying
primitive before assuming a gap.

**Also learned the hard way**: never run `npm run supervisor` directly against
a live working checkout with uncommitted changes in it. The Supervisor's
startup safety gate (`git reset --hard HEAD` + `git clean -fd` on `REPO`,
guarding against the live base checkout drifting) treats any uncommitted edits
as unexpected drift and silently wipes them — no warning, no confirmation.
Commit first, or point `BOS_REPO` at a disposable clone, before testing
anything under the real Supervisor.

## "The process is alive" is not "the feature works"

The Supervisor is PID 1 in a BOS container. It survives the death of the base
Next.js server, so the container keeps reporting `Up` while BOS is unreachable.
This produced a 10.5-hour production outage that nothing noticed — not Docker,
not the bastion, not the admin UI.

Generalise it: **anything that supervises a child must report on the child, not
on itself.** If you add a component that fronts another process, expose a
liveness signal that actually probes the thing users depend on
(`/__supervisor/health` probes base; the image `HEALTHCHECK` probes that). And if
you add a long-lived process, make its death observable and recoverable — an
unexpected exit should restart with bounded backoff and then *give up loudly*
rather than retry forever, so the status tells the truth instead of hiding a
crash loop.

## Log the signal, not just the exit code

`next dev` exits with code **0** when the kernel OOM-kills its `next-server`
child. Code-only logging therefore reported a clean shutdown for an
out-of-memory kill, which is exactly why the outage above stayed invisible for
hours.

Whenever you handle a child-process `exit`, take both arguments and report both:

```js
proc.on("exit", (code, signal) => { /* signal is the interesting one */ });
```

Treat a `SIGKILL`, or a code-0 exit from a process that was actively serving, as
a probable OOM and say so in the message. The cheapest confirmation is the
cgroup: `oom_kill > 0` in `/sys/fs/cgroup/memory.events` proves a kill happened,
and `oom == 0` alongside it proves the **host** ran out rather than the container
hitting its own limit.

## Dev mode is not a deployment mode

`next dev` keeps Turbopack's compiler resident in the serving process and grows
without bound under request load. Measured on identical code and identical
traffic:

| | `next dev` | `next start` |
|---|---|---|
| RSS at boot | 2181 MB | 130 MB |
| Per API request | +0.78 MB | +0.054 MB |
| 4 min sustained load | 2.4 → 7.1 GB, no plateau | 198 → 249 MB, plateaued |

On a 16 GB host the dev server reached a 15.8 GB peak and was OOM-killed. Base
therefore runs in production mode in any deployment (`BOS_BASE_DEV=0`); previews
always did. Local dev keeps dev mode but bounds it with
`BOS_DEV_MAX_OLD_SPACE_MB`, which caps the **heap** only — measured RSS lands at
roughly twice the cap, because about half the footprint is outside V8's old
space.

The unbounded growth itself was upstream: React's dev-only Server Components
async-debug tracking kept every **page** render's promises and stack traces in a
process-wide map (react#36836, next.js#99983) — 790 KB per render on Next 16.2.9,
nothing per API request. Next 16.4.2 bounds it: 11 KB per render over 300 renders.
Measure it, post-GC, on a running rig with `npm run e2e:rig heap-report [url] [n]`;
a heap that only looks large may be garbage, since Next's restart guard counts
uncollected heap. The resident compiler remains, so dev mode is still not a
deployment mode.

## If a capability is gated on an env var, every spawn path must set it

`BOS_SUPERVISOR_URL` was set by only *one* of the Supervisor's two spawn paths
(the dev-mode base). Everything keyed off it silently degraded for anything
started the other way: the service-WebSocket proxy path advertised by
`/api/services/<id>/config` (so the Terminal app fell back to a direct
`host:3001` the browser cannot reach), Supervisor-backed git, and log shipping to
the central store. Nothing failed loudly; three features just quietly weren't
there.

The bug was latent for as long as only one path was in use, and surfaced the
moment the other became the default. When you add an env-gated capability, set
the variable in one shared place, or assert it on every path — do not rely on
each `spawn()` call site remembering.

## Health is observability; never let it gate traffic

The bastion tracks whether each instance is actually serving. An early version of
that also used the verdict to decide whether to proxy — so a single failed probe,
or a legitimate cold-start `next build` window, turned into a total outage where
every API call returned `503 "BOS instance not ready"` and the whole desktop
looked broken.

Keep the two concerns apart: report health for humans and dashboards; route
traffic on whether the container is up. When the upstream is genuinely down its
own error page is more useful than a synthetic one from the layer in front.

## Behind the Bastion, trust ends at the container's door

BOS has no login of its own; behind the Bastion it trusts what arrives — a
request with no claim header is "local", one without `Sec-Fetch-Site` passes
the same-origin guard. Each of the following once made that trust reach too
far, and each rule is now enforced in one place:

- **No two users' containers share a network.** On the shared `bos-net`, any
  container could `curl http://bos-bob:8090/api/fs…`. Each user's container is
  on its own network with the Bastion as its only neighbour
  (`ensureUserNetwork`, `placeOnUserNetwork`), and every start goes through
  `startUserContainer`.
- **Nothing gets in except loopback and the Bastion.** The Supervisor's public
  port admits a request by its socket's peer address (loopback) or by the
  container's own Bastion proof — never by a header that merely claims
  locality (`tools/supervisor/lib/front-door.mjs`). Any server the Supervisor
  starts listens on loopback behind the Bastion; one listening on every
  interface is a way around the door.
- **A credential reaches only what it is for.** A service secret is confined to
  its own service's routes (`secretMayReach`), at the Bastion and again at the
  door, judged on the path as the container resolves it.
- **The Bastion's own credentials never cross into a container.** Its cookies
  (`BASTION_COOKIES`) are stripped from everything forwarded, HTTP and
  WebSocket alike — code in the container can read any header it is sent.

What the two sides agree on — header and env names, `behindBastion`, the scope
rule — is written once, in `bastion/src/gateway-contract.cjs`, and read by both.
[Deployment](deployment.md) has the details.

## Anything that stops something must log why

The bastion's idle reaper stopped containers with no log line at all, which made
overnight disappearances impossible to explain from the bastion log and cost real
diagnostic time. (The reaper is now removed — instances run until explicitly
stopped — but the rule outlives it.) Every stop, kill, prune or eviction should
record what it stopped and on whose behalf.

## A stale `.next` can outlive the file it references

Deleting or renaming a module that a cached Turbopack chunk points at leaves an
artifact referencing a path that no longer exists. A cold start recompiles and is
fine; an **in-process** dev-server restart loads the stale chunk and hard-fails:

```
Error: An error occurred while loading instrumentation hook:
Could not parse module '[project]/instrumentation.ts', file not found
```

Which means the hook did not run at all. `reprovisionUpdateSrc` already clears
`.next` for this reason; production base is immune because it builds in a fresh
worktree. If you delete or rename a module referenced from a build artifact,
clear `.next` once.

## Measure before attributing, and don't trust one sample

Two mistakes worth not repeating from the memory investigation:

- A single `top -H` snapshot showed Turbopack's `tokio` threads hot, and that was
  read as "the memory is Rust-side". A controlled measurement showed the opposite
  attribution for the growth. **One sample is not a measurement.**
- Capping V8's old space was assumed to cap RSS. It does not — RSS landed at ~2×
  the cap. Heap and RSS are different quantities; attribute by thread name
  (`tokio-runtime-worker` = Rust/Turbopack, `node`/`next-server` = V8) and prefer
  an A/B run under identical load over reasoning from a snapshot.

When you claim a cause, state what you measured and what you did not.

## Installing copies nothing — it is one symlink

Installed state is exactly one symlink per item:

```
data/system/<item-id>        -> the item, wherever it lives
                                 data/marketplace/<mktId>/items/<id>   or   data/user-marketplaces/<mktId>/items/<id>
data/system/config/<item-id>/   real directory, seeded from the item's config/ defaults
```

Facets are found by a **depth-2 scan** of `data/system/` — `<id>/app/`,
`<id>/services/service.json`, `<id>/plugin/bos-plugin.json`, `<id>/spec/`,
`<id>/docs/`, `<id>/method/method.json` — and the link itself goes with one `rm`.
Config is the one permitted copy of item content, because it is mutable *state*:
BOS writes a bound service's `runtime.json` there, which must never land inside a
read-only marketplace clone — and which install never seeds from an item, since it
claims a port is bound right now.

**The agents an item brings are copied**, by the bundled-asset seeder, into
`data/agents/<id>/`, each with BOS's provenance record (`.installed-from.json`,
with the content hash of the copy it made). An agent is a definition the user
edits in Settings, so it needs a writable home; the provenance is how BOS knows the
copy is the item's (`itemAgentCopies`). They leave with the item: uninstall removes
every copy the user did not edit, and keeps — and reports, as `keptAgents` — the
ones the user edited (057 FR-018). A user's own agent that
happens to share an id was never the item's copy and is never removed. (An item's
skills are not copied: they are symlinked read-only into `data/skills/`.)

What the user ALLOWS an item's agent is not part of the copy (068): it lives
beside it, in `.permissions.json` — a diff against the item's defaults, outside
the content hash — so an update replaces the definition and keeps it, and only a
change to the agent's content is a conflict. A marketplace sync seeds the items
it changed at once (it used to wait for the next restart); an update that no
longer ships an agent removes its copy by the uninstall's rule; an uninstall
removes the overlay even of an edited copy it keeps.

Five rules fall out of this, and each of them was a bug first:

**Never write into an item.** `app.json` belongs to whoever authored the item, and
for a marketplace item it sits in a clone. Provenance (`origin`, `marketplaceId`)
is *derived* from where the install symlink resolves, so there is nothing to
persist. An earlier revision wrote `app.json` into the user's own marketplace
(`items/<id>/app/`) even for someone else's app — creating content in a repository the user may
publish, and colliding with the correct link into the clone.

**Never `rm` a path that resolves through the symlink.** `uninstallBosPlugin` did
`fs.rm(data/system/<id>/plugin)`, which resolves *into the marketplace clone* —
deleting the item's source instead of uninstalling it. Uninstall removes the
link, never the target.

**BOS unloads a plugin, not the plugin itself.** Each item plugin gets its own
SDK object, bound to its item (`makeItemSdk`, `src/lib/bos-plugins/sdk.ts`), and
every `register*` call on it — hook sets included — is recorded in that item's
ledger (`src/lib/bos-plugins/ledger.ts`). Unloading releases the whole ledger
whether or not the plugin's `deactivate()` unregistered anything — or threw
half-way — and a plugin whose `activate()` throws has its partial registrations
released and fails to load (a fresh install then fails with the cause and removes
the link it made). A `deactivate()` failure does not block an uninstall, but comes
back as a warning in its result, which every caller shows. Before this,
uninstall trusted `deactivate()`, so a plugin that forgot one left a route
answering and a voice engine selectable after its files were gone
(`tests/apps/plugin-item-lifecycle.test.ts`). See
[Item plugins](plugins/item-plugins.md).

**Never `require` through the link.** Node remembers what a path *resolved to*
for the life of the process (its path cache, and a realpath cache inside its
CommonJS loader that nothing can clear), so a module required as
`system/<id>/plugin/index.js` stays pinned to the folder the link pointed at
the first time. Role Play, uninstalled from marketplace A and reinstalled from
B after A was removed, kept running A's code against A's deleted folder. The
loader requires an item's code by its real path (`fs.realpath` of the link, at
load time) and purges the cache under the root it recorded when the code stops
(`tests/apps/item-plugin-reinstall-elsewhere.test.ts`). A Worker (a service) is
not affected: each one starts with a loader of its own.

**Capability grants are BOS state, not item content.** They live in
`data/system/config/<id>/capabilities.json`. A permission grant stored in
marketplace-controlled content could silently widen itself on the next `git pull`. Only a
missing file means "never granted": a damaged one throws naming it (the item is
left out of the listings and logged) (`tests/apps/capabilities-damaged.test.ts`).
**What a manifest declares is a request, never a grant:** the install decides
the grants once — the user's own app gets what it declares, a third-party app
only what the user confirmed in the install's consent dialog — and a read never
writes one. A "migration on first read" that wrote the declaration into the
grants file once gave every app from every marketplace whatever it asked for,
and made the declaration gate on `assistant`/`plugin`/`voice` no gate at all
(`tests/apps/install-grants.test.ts`).

## A copy BOS updates must keep what the user owns apart from what the item owns

An item's agent is a copy BOS replaces on every update, guarded by a content
hash: "the hash moved" means "the user edited it", and the update then asks
*keep yours or replace*. Settings → Agents used to save a permission by
rewriting the agent's whole `AGENT.md` — so the MCP server an item NEEDS its
agent to be allowed (062 C-5) made the copy "the user's edit", and every later
update a choice that lost something: keep yours and lose the item's new prompt,
or replace and lose the server.

The fix is not a smarter merge. It is two files with two owners (068): the
item's definition (`AGENT.md`, hashed) and the user's overlay
(`.permissions.json`, a diff of ids added and removed, excluded from the hash as
bookkeeping). Three rules keep them apart, and each was a trap:

- **One composition point** (`resolveAgents`) applies the overlay; nobody else
  knows it exists. A second reader that composed for itself would drift.
- **One writer** (`saveAgentChange`) writes content from the DEFINITION, never
  from the effective agent — a prompt save that spread the effective agent would
  bake the overlay into the definition, and the diff, the "Yours" marks and the
  uninstall's cleanup would all silently vanish.
- **The update keeps it**: `copyAsset` used to `rm -rf` the copy before copying
  — fine while the folder held only the item's files, a deletion of the user's
  permissions once it did not.

A diff, not a stored list: a full list frozen when the user touched it would
lose every default the item adds later.

## One scanner per directory, or the registries will drift

Apps, services and plugins all read installed state, and each used to scan for
itself. That is how `ServiceRegistry` came to scan the local marketplace flat while the
marketplace client scanned `items/` — two subtly different scans that silently
disagreed about what existed, for an unknown period.

There is now exactly one implementation (`src/system/items/installed.ts`), and
every registry consumes it. If you add a subsystem that needs to know what is
installed, call it; do not add a fourth `readdir`.

The same goes for **which facets an item has**: one reader, `readItemFacets(itemPath)`
in that module, used by the installed-item scan and by the Marketplace install
before anything is linked. Install, boot and the consent check therefore see the
same facets (057 FR-005). The Marketplace install used to decide what to load
from the catalog's keys (`integration`, `voiceEngine`) while boot read the
directory, and the two disagreed about the same item. A catalog key now only
decides whether an item is offered at all.

## Whatever moves a repository that hosts items is an item update

Installing is a link, so an item's code is whatever its repository's checkout
holds right now — and the ways to move a checkout keep multiplying: the
Marketplace's sync, Settings → Repositories' Pull and Adopt, the setup wizard,
`reconcile` (agent tools, a conflicted Pull, the Supervisor's coupled repos).
The sync was the only one that asked consent for changed code and reloaded the
plugins afterwards; a Pull of the user's own marketplace did neither, and Role Play's new app
called a route its old plugin, still in memory, did not have.

The steps around a move are one function, `updateHostedItems`
(`src/system/items/update.ts`): consent before, re-seed and reload after. A move
made in another process — the Supervisor's promote, which merges a branch's marketplace after
base has started — is announced to base, which runs the after-move half
(`POST /api/items/update`). A new
way of moving such a repository calls it rather than copying the steps it
needs, and a caller with no dialog to ask consent with refuses by name.
"Hosted" is decided by path against the repository's own work tree — BOS's
checkout contains `data/` in development, and the repositories in there are
their own.

## Migrations must run before the things that read what they move

Moving `configDirPath` to `data/system/config/<id>` without the migration in place
left services reading a directory that did not exist — starting configless and
failing to write `runtime.json`, which silently breaks anything resolving a
service's port. And loading plugins *before* the migration meant that on the very
boot which migrated them, nothing loaded: the old directory was no longer read and
the new facet did not exist yet.

When you move where something lives, the migration and every reader move in the
same change, and boot order has to put the migration first. Neither of those
failures showed up in `tsc` — only in running it.

## A platform's deploy checkout is not a git remote you can rely on

BOS fetches per-user source updates from the deployment's *own* working copy
(`/bos-src`). That looked like a free git remote and is not one: PaaS platforms
clone `--depth 1 --single-branch` and may delete and re-clone the directory on
every deploy. Both properties break it as a fetch source — no connecting history
to send, no merge base, and objects that vanish underneath clones made from it.

The general rule: if you fetch from a path someone else's tooling manages, you own
neither its history nor its lifetime. Either fetch from the real remote, or repair
the checkout automatically somewhere that re-runs on every deploy — a manual fix
in an ephemeral directory is undone by the next deployment. And when history is
unavailable, degrade explicitly: `--depth=1` for operations that only need the tip
(never on a full clone, which it would truncate), and a refusal that names the
cause for operations that need a merge base.

Corollary for error handling: `did not send all necessary objects` and
`revision walk setup failed` are git telling you the *remote* is shallow. Decode
plumbing errors like that into the actual cause — the raw text sent the first
investigation looking at the wrong repository.

## Two producers of the same output will disagree — and one of them caches

Spoken replies had two independent producers: `useVoice` for session activation
modes and a passive `VoiceTTSPlayer` for the rest. Each fetched the voice config
once at mount and never refreshed it, and each applied its own gate. The failure
was not subtle once it happened: replies were spoken after the user switched
speech off, and synthesized **twice** when both producers believed it was on. The
same reasoning applied to the control — the flag had a checkbox in Settings *and*
in the mic popover, so the two views drifted and the stale one won silently.

Two rules fall out. **One producer per output**: if a second component needs the
same behaviour under different conditions, widen the first one's condition instead
of cloning it. **One control per piece of live state**: configuration ("how it
works") belongs in Settings, activation ("is it on right now") belongs where the
user is acting, and only there.

## A cursor over streamed text loses whatever never reaches a render

The chat store clears `streamText` the moment a message finalizes, so tracking
"what has been spoken" as an offset into a snapshot of that text assumes every
delta is rendered. It isn't: a short reply arrives as a single delta, React batches
it with the finalize event, and the text goes from empty straight back to empty —
the whole reply is skipped. Key such cursors by the **message id** and let the
finalized message be the authority, with the stream only as an early-start
optimisation. Then a reply is handled exactly once whether it streamed over seconds
or landed in one frame.

## Debounced saves must accumulate, not replace

`VoiceTab`'s debounce restarted its 600 ms timer holding only the newest patch, so
changing two fields in quick succession persisted only the second — while the UI
kept showing the optimistic value for both. A setting that looks saved and isn't is
worse than one that fails loudly, and it is indistinguishable from the feature
ignoring the setting. Merge pending patches; flush the merged patch.

## An invariant between two flags belongs in one value

"Video means audio and video" is an invariant. Expressed as two booleans it is a
rule someone has to maintain at every write, and every unmaintained path produces a
state the product has no meaning for — a face on screen with the sound off. As one
value (`voiceOutput: "off" | "audio" | "avatar"`) the bad state is not
representable, the buttons become pure mappings between values, and there is
nothing to keep consistent.

Reach for this whenever two flags have an implication between them. The test is
whether you can write down a combination that "shouldn't happen": if you can, it
will, and it should not have been expressible.

## Liveness is something the renderer proves, not something a socket implies

An engine's audio sink swallows every utterance — BOS hands it the audio and
withholds local playback so nothing is said twice. That was gated on the plugin's
own "my WebSocket is open", and closing the avatar's window didn't close the socket,
so replies went to a face nobody could see: **a silent assistant, no error**.

The fix is a lease the renderer keeps renewing while it is actually rendering, which
expires on its own. Anything downstream requires a live lease, not a claim. When
some component's output can be *taken over* by another, don't ask the taker whether
it is ready — require continuous evidence, and make the fallback automatic when the
evidence stops. "Remember to release it" is not a design.

## Own the lifecycle where the thing is visible

The engine session used to start and end with the microphone, which was wrong in
both directions: deactivating the mic tore down a live avatar, and closing the
avatar left its connection up. It now begins and ends with the window that shows
the face — the surface that can actually appear and disappear.

Attach lifecycle to whatever the user can see and close, and let everything else
derive from it. Related: prefer letting the server resolve "which session is
current" from that state over having the client keep a copy that can go stale.

## Removing a facet removes every handle the UI had on the item

Making `live-avatar` plugin-only was right architecturally and broke three things
at once, all invisible from the diff: the Marketplace could no longer install it
(its installable-facet check knew `app`, `skill`, `services` and nothing else), it
appeared on no Settings page once installed (Settings → Apps lists apps; Settings →
Plugins is an unrelated registry), and it could not be uninstalled at all. The item
was installed, active and working — and looked, to the user, entirely absent.

An `app` facet had been doing double duty as the *handle*: the thing you install
through, see in a list, and remove. When you take a facet away, ask what UI was
reaching the item through it. And prefer capability checks that enumerate what
exists (`hasPluginFacet(item)`) over ones that hard-code the shapes someone
happened to think of first.

The general rule: **an item's management surface must not depend on it happening to
ship a window.** Install, list and uninstall are properties of an item, so they
belong on the item — one `install-item`, one `uninstall-item`, one scan that
answers "is this installed", each dispatching on the facets actually present.

**One uninstall, behind every button.** `uninstallItem` (`src/system/items/uninstall.ts`,
057 FR-005c) is what the Marketplace, Settings → Apps' app rows and plugin rows,
Purge, and the agent's `app_uninstall` all run. There used to be three paths, and
only one unloaded a plugin: an item uninstalled from its app row kept its plugin,
its routes and its hook sets running until the next restart, and
`DELETE /api/services` also left its consent on record. If you add a way to
uninstall, call it — do not remove a link yourself.

## Volatile content at the head of a prompt costs you the entire cache

Every prompt-caching scheme matches a **prefix, from token 0**: llama.cpp's
longest-common-prefix, OpenAI's automatic caching, Anthropic's `cache_control`
breakpoint. One changed character at position 0 discards the whole thing.

BOS opened every system prompt with `Current date/time: 2026-09-26 09:00:13 UTC`
— second resolution, at character 0. Measured against the production llama.cpp
server with a 2,470-token prompt and one output token:

| prompt | `prompt_n` | `cached_tokens` | wall |
|---|---|---|---|
| identical repeat | 4 | 2466 | 378 ms |
| timestamp +1 second | 2470 | 0 | 2,173 ms |

Same prompt, one character different, 6x slower and nothing cached.

The rules:

- **Order prompt content by volatility, most stable first.** Policy, agent
  personality, skills index, tool definitions — then the conversation. Anything
  that changes per request goes last or goes in a tool.
- **"Move it to the end of the system prompt" is not the fix.** The system
  prompt is the first element of the message array, so a divergence in its last
  line still invalidates every conversation message after it. Volatile content
  has to go after the *conversation*, or be made stable (rounded, bucketed),
  or be fetched on demand.
- **Round, don't drop.** An hour-resolution clock keeps a whole session on one
  prefix and is accurate enough for almost everything. An agent that genuinely
  needs the second should call a tool for it.

The same reasoning applies to compaction: rewriting history mid-conversation
moves the divergence point backwards and throws away everything after it, which
is why the compaction design says compact rarely and in large chunks rather than
trimming a little on every turn.

## You cannot tell "the feature is off" from "the feature is unmeasured"

The caching bug above sat there indefinitely because BOS could not observe it.
`toTokenUsage` read a FLAT `cached_tokens`, but every OpenAI-compatible server
nests it under `prompt_tokens_details` (the Responses API uses
`input_tokens_details`). The field was always `undefined`, so cache hits and
cache misses looked identical from inside BOS — and nothing wrote token usage to
the timeline log either, so there was no history to check.

Two habits fall out:

- **When you integrate a provider field, verify it against a real response
  body**, not the shape you expect. The fix here was three lines; finding it
  required running two requests against the live server and reading the JSON.
- **Distinguish zero from absent.** `...(cacheRead ? {...} : {})` drops a
  reported `0`, which is exactly the "the provider answered and it was a miss"
  signal you need when debugging a cache. Test for `undefined`, not truthiness —
  the same trap as `projectUnitCount(...).catch(() => 0)` reporting a failed
  count as "removes 0 specs".

## A whole-file writer must not run before the file has been read

`AgentLoopIO.saveMessages` replaces the conversation on disk. The agent loop
reads the transcript into `messages` as its first act and appends from there, so
every save is naturally "what was there, plus what we added" — until you add a
flush on the *exit* path (049's FR-010: a steering message accepted after the
last step boundary still has to be persisted). An exit path runs for failures
too, including a failure in `loadMessages` itself, and at that moment `messages`
is an empty placeholder. One `saveMessages` there replaces the user's whole
conversation with the one message that arrived late.

The guard is a flag set immediately after the read (`transcriptLoaded`), not a
`messages.length > 0` test — "the transcript is empty" and "the transcript was
never read" are different facts, and only one of them is safe to write over.
Generally: whenever a read-modify-**replace** writer gains a second call site,
ask what the in-memory copy holds on the path that reaches it, not on the path
you were thinking about.

## A check on a path's text cannot see a symbolic link

`relPathOk`, `jailResolve` and every `startsWith(root + path.sep)` judge the
path as written. A repository can commit a symbolic link, git checks it out as
one, and `readFile` follows it: a registered marketplace's
`items/x/app/leak.txt -> /home/…/data/provider.json` passed every textual check,
and the app route served it. So content from someone else's repository is judged
where it **really** leads — at the add and at every sync, a registered
marketplace whose links leave the repository is refused, naming them
(`src/lib/marketplace/clone-links.ts`, which resolves each link through the
others in git's tree, before the clone moves); Adopt and a build refuse any link
by name; the app route compares `realpath`s (`isPathInside`,
`src/os/path-jail.ts`) and answers 403 (`tests/apps/marketplace-clone-symlinks.test.ts`).
A link's text is not where it leads either: `escape -> up/..` reads as inside,
and with `up -> ../..` it is the repository's parent.

The same holds for a path someone else's DATA names. A method pack's
`method.json` is a stranger's text that BOS turns into `fs` calls — a runtime
copied from `../../../../home/<user>/.ssh` into a repository, a phase's
"instructions" written over an agent's `AGENT.md`, a templates mount of `/`. Its
ids and paths are refused by text at registration (`descriptorPathProblems`,
`src/lib/specs/method/validate.ts`) and judged where they really lead at every
use (`declaredPath`, `src/lib/specs/method/pack-path.ts`) — see
[method packs](method-packs.md) → "Every path a pack declares stays inside its
root".

## Fetched archives and shell lines each have one door

Two places where BOS hands someone else's bytes to a mechanism that will obey
them. **An archive from upstream** is unpacked only by `extractTgz`
(`src/lib/specs/method/tar-extract.ts`), never by the system `tar`, which creates
what the archive says — a symlink that skill reads and run_command's staging
follow out of the release, a hardlink to any file BOS can reach, a member at
`../../x`. The extractor creates directories and regular files inside its
target; links are listed, not made; anything else refuses the archive. **A value
written into a shell line** — a path, a method pack's env — goes through
`shellQuote` (`src/lib/system/shell-export.ts`); a directory named `bin$(…)` in
`export PATH="…"` once ran shell of a pack's choosing. A pack's env passes
`envRefusals` first: `LD_PRELOAD`, `BASH_ENV`, `PYTHONPATH`, `NODE_OPTIONS` and
their kin turn every program a command starts into the pack's
(`tests/assistant/run-command-method-tools.test.ts`, `tests/specs/upstream-fetch.test.ts`).

## Root never acts on a tree the user writes — not even through git

The Bastion is root and holds the Docker socket; each user's `src/` and `data/`
are written by that user's BOS and everything it runs. Three ways that became
root on the host, all with ordinary-looking code: `git -C <user's src> status`
obeys that repository's `.git/config` (`core.fsmonitor` runs a command; so do
hooks, filters, `core.sshCommand`, credential helpers); `writeFileSync(tmp)` in
the user's `data/` follows a link planted at `tmp`; and the container entrypoint's
`chown user:user data/vfs` follows a `vfs -> /etc`. So: git on a user's checkout
runs only in their git sandbox (`withUserSandbox`, `bastion/src/user-sandbox.ts`)
— no `-c` override list closes every executable config key; a file the Bastion
reads or writes in `data/` goes through `bastion/src/user-files.ts`, which
refuses a link at every component and writes as the container's account; and the
entrypoint refuses a link before every root `mkdir`/`chown` under the data mount
(`refuse_link`). See [deployment](deployment.md) → "The Bastion is root".

## Keep mirrors in sync

`tool-manifest.ts` mirrors the registered actions (Tools panel). `specs/` mirrors
architecture. `docs/usage` + `docs/dev` (the source trees the in‑OS Docs app renders) mirror features for users and developers. Update all relevant mirrors
when you change behavior. Record intentional divergence and open decisions in the
spec that owns the behavior.
