# Plugin pipeline (agent-loop hooks)

Server-side plugins that hook into the assistant's run loop — before/after the
LLM call, before/after each tool call, on completion, on error. Distinct from
[Service Daemons](../apps/services.md), which are long-running background
processes, and from the assistant's own interception seam documented in
[Assistant overview §Run hooks](../assistant/overview.md) (`src/lib/assistant/hooks.ts`,
which plugins compose into).

There is **one** plugin registry (`src/lib/plugins/registry.ts`). BOS's built-in
plugins register into it, and so does every hook set an installed item's plugin
declares (§5, 057). What an item's plugin can do beyond hooks — its data, the
VFS, routes, events for its app, consent — is
[Item plugins](item-plugins.md).

---

## 1. What a plugin can do

A plugin implements any subset of `BosPluginHooks` (`src/lib/plugins/types.ts`)
— which **is** `RunHooks` (`src/lib/assistant/hooks.ts`), re-exported: one
declaration, so a new hook point needs no second copy (067 A-4):

Each hook has a **class** (`HOOK_CLASSES`, `hooks.ts`), and the class is what
decides what its failure does (060):

- **preparer** — long work the reply needs done first (067). **Every** set's
  runs, in set order, one at a time; its failure or timeout **fails the run**
  naming the set, and no later set prepares — a prompt composed from a stale
  index is the plausible wrong value. Not a provider (two items may each need
  to prepare) and not an observer (a contained failure would compose from
  stale data).
- **provider** — supplies something there is exactly one of. **At most one set
  may provide it for a scope**; two is refused at selection, naming both. A
  provider's failure or timeout **fails the turn**, naming the set — containing
  it would mean the model silently received BOS's default in place of the
  provider's, a plausible wrong value.
- **contributor** — results combine; a failure is contained and reported, and
  the other sets still contribute.
- **observer** — watches; a failure is contained and reported.

| Hook | Class | Timing | Can do |
|---|---|---|---|
| `prepareTurn(view, ctx)` | **preparer** | Once per run, after the user's message is saved, before anything composes the prompt | Long work the reply needs — a re-index, a warm-up — under the budget its set declared (≤ 10 min, §5), reporting progress with `ctx.progress(text)` (067) |
| `composeSystemPrompt(ctx, blocks)` | **provider** | Before the LLM call | **Replace** the system prompt for this scope, from BOS's own named blocks (060) |
| `runOptions(ctx)` | **provider** | Once per run | Supply sampling for this scope (the run body still wins per parameter, 060 FR-016a), and `maxOutputTokens` — a cap on each reply, never above the provider's budget |
| `compact(request, ctx)` | **provider** | Every model turn | Replace BOS's compactor for this scope; BOS's own (`bos-compactor`) is the default implementation (060 FR-021). The request carries `budgetTokens`, the budget BOS's own compactor works to, and `tokenRatio` — the provider's count of the whole request divided by the estimator's figure (022 Amendment A; 1 when the provider does not count): multiply an estimator figure by it to get the provider's tokens. Whatever a compactor returns is counted again before it is sent |
| `injectContext(view, ctx)` | contributor | Every model turn | Put context into the model's view at a depth, never into the transcript (060) |
| `onModelRequest(record, ctx)` | observer | Each model request, as sent | Observe the exact body after provider conversion — no credentials — with `messageId`, `attempt` and the sampling it `dropped` (060 FR-013) |
| `onModelResponse(record, ctx)` | observer | Each attempt, however it ended | Observe the raw reply (cues inline), tool calls, usage, `startedAt`/`firstTokenAt`/`endedAt` — or the failure's `kind` (060 FR-014) |
| `extendSystemPrompt(ctx)` | contributor | Before the LLM call | Append text to the system prompt (multiple plugins concatenate) |
| `beforeToolCall(call, ctx)` | contributor | Before a tool executes | Veto or inspect a tool call — first `deny` wins |
| `afterToolCall(call, result, ctx)` | observer | After a tool executes | Observe the settled result |
| `afterRun(response, ctx)` | contributor | After the LLM responds | Inspect/rewrite the response |
| `onRunFinished(summary, ctx)` | observer | Run completion (any reason) | Observe |
| `onError(error, ctx)` | observer | On error | Observe |
| `onSpeechSettled(settlement, ctx)` | observer | One assistant message's speech is over — `spoken`, `stopped`, `failed` or `not-spoken`; exactly once per message of a chat run, possibly after the run ended (061) | Start work that must wait for the reply to be heard |

`HOOK_POINTS` (`src/lib/assistant/hooks.ts`) is the one list of these points;
`registerHooks` checks an item's declaration against it (§5). `HOOK_CLASSES`
sits beside it as `satisfies Record<HookPoint, HookClass>`, so **a new hook
point does not compile until it has been classed**.

> **`beforeRun` is gone** (060 FR-012). It and `injectContext` answered one
> need — put something in front of the model that is not in the transcript —
> and `beforeRun` answered it worse: it handed over the whole array and trusted
> what came back, offered no way to say *where*, ran once per run rather than
> once per turn, and its result became the array the loop worked from, so
> "never persisted" was a property of the caller's care rather than of the
> design. It had no implementer. Use `injectContext`.

### `prepareTurn` — long work before the reply (067)

`prepareTurn(view, ctx)` runs **once per run** — not per model turn: what it
prepares (an index, a warm cache) is the run's, and asking again between tool
steps would repeat minutes of work. A draft and a continue run it too
(`ctx.generation` says which); a message steered into a running run does not
re-run it. It runs **after** the user's message is saved — `view` is the
transcript as saved, that message included, read-only — and **before**
`composeSystemPrompt`, `extendSystemPrompt`, `runOptions` and the first step,
so every other hook may use what it prepared.

- **Its budget.** Without one it has the 15 s every plugin hook has. A set
  declares a longer one, for `prepareTurn` only, in its registration:
  `budgets: { prepareTurn: 300_000 }` — at most `PREPARE_TURN_CEILING_MS`
  (600 000 ms, 10 min: the longest one thing in a run already waits). A budget
  for any other point, for a `prepareTurn` the set does not declare, a
  non-integer, ≤ 0 or above the ceiling is refused **at load**, by name
  ([item plugins §3](item-plugins.md)). `limitFor(set, point)` is the one place
  a limit is read.
- **Progress.** `ctx.progress("re-indexing 340 of 912 messages")` reaches the
  run's viewers as the run event `turn_preparing { set, text }`; the Assistant
  draws it as **Preparing… <text>** until the model turn begins. A set that
  starts preparing is announced at once (no `text`), so one that never reports
  still shows the run is preparing, not stuck. The text is a string of at most
  200 characters (else a `TypeError`, which fails that `prepareTurn`); at most
  one event per 250 ms reaches viewers, the latest text winning, and the last
  text is always delivered when the set settles (`turn/prepare.ts`).
- **Its failure fails the run**: `run_finished { reason: "error", error,
  failure: { kind: "hook", set, hook: "prepareTurn", cause, timedOutAfterMs? } }`
  (§1, "A run failed by a hook"). No model request is made; the user's message
  stays.
- **In a delegation**, a named delegation's `prepareTurn` (when its scope names
  it) runs in the inner loop, and its `turn_preparing` reaches the parent run as
  the delegation tool's progress — which also keeps that tool's idle timer from
  firing while the preparation reports.

### `injectContext` — context for one turn, at a depth

Called **every model turn** with a read-only view of the messages, returning
`{ content, depth?, role?, label? }[]`:

- **`depth: 0`** (the default) is *after* the last message; `1` is before it.
  A depth past the start clamps there — compaction legitimately shortens what
  the depth was measured against.
- An injection is **never placed between a tool call and its results**; the
  insert point moves to the nearest boundary (the later one, on a tie).
- **`role: "system"`** renders as `[system: <label>]…[/system]` inside a user
  turn. `ChatMessage` has no system role, and inventing one would change a type
  the UI, the compactor and all three provider converters share.
- Injections are **computed before compaction and inserted after it**
  (`turn/pipeline.ts`): their size is reserved out of compaction's budget, so
  an injection can neither be compacted away nor push the request past the
  window. One step for both would make either the budget wrong or the
  injection compactable.
- They reach the model and **nothing else**. The stored transcript is identical
  to one from a run with no injections.

### `composeSystemPrompt` — providing the prompt rather than extending it

`extendSystemPrompt` appends, which is the wrong shape for anything that needs
to *be* the prompt: BOS's own instructions, skills index and tool-groups block
are still in front of it. `composeSystemPrompt` receives BOS's prompt as its
named blocks and returns the whole prompt for its scope:

```ts
composeSystemPrompt: async (ctx, blocks) => `You are Marisol.\n\n${blocks.memory}`,
```

The blocks are `{ dateTime, defaultPrompt, agentPrompt, memory, skills, mcp,
knowledgeBases, toolGroups, voiceCues }` (`composeInstructionBlocks`,
`src/lib/agent/instructions.ts`) — nine, each a string, **empty rather than
absent**, so a provider can place every one without checking which exist.
`voiceCues` is the active voice engine's cue instructions, filled for a spoken
(chat) run while voice output is on (061); `joinBlocks` puts it last.
BOS's own `joinBlocks` is the default implementation of the same contract, not
a special case beside it.

- Return **`undefined`** for "not mine": BOS composes, and the turn proceeds.
  Declining is not failing.
- Return **`""`** for a deliberately empty prompt. The two are deliberately
  distinct — collapse them and "no system prompt at all" becomes inexpressible.
- `extendSystemPrompt` contributions are still appended **after** a provider's
  prompt. A provider replaces what BOS *composed*, not what the model finally
  receives, so voice-mode's cue instructions still reach a character.

`ctx` is the `HookContext` — `{ runId, conversationId, agentId, owner,
runKind, generation?, sets, signal }`. `owner` and `runKind` say which run this
is (§4); `generation` is `"continue"` or `"draft"` for those runs (059). In a
named delegation `agentId` is the delegated agent's; the delegation's tools
still act as the parent
([Sub-agents](../assistant/sub-agents-and-delegation.md#hooks-in-a-delegation-057)).

- **`ctx.sets`** (067) — the ids of every hook set selected for this run, in
  the order they compose (frozen), built from the very sets `selectRunHooks`
  composes. `bos-compactor` is in every run's sets (it is the default
  implementation), so a hook tells "BOS's standard compactor serves this run"
  by its own compactor set being absent — before compaction runs. Role-play:
  `!ctx.sets.includes("roleplay:memory")` ⇒ recall off.
- **`ctx.signal`** (067) — this invocation's own signal. It aborts when the
  run is **stopped** (reason: a `DOMException` named `AbortError`) or when the
  invocation's **own limit** passes (a `TimeoutError` naming it). Hand it to
  whatever the hook awaits — `sdk.embeddings.embed(texts, { signal })`,
  `sdk.llm.complete({ signal })`, `fetch`. `onRunFinished` and
  `onSpeechSettled` run after the run (`POST_RUN_POINTS`): their signal is not
  linked to the run's stop, only to their own limit — linked, every
  `onRunFinished` of a cancelled run would start aborted.

Every hook invocation runs through **one guard** — `runHook` in
`src/lib/assistant/hooks.ts`, applied by `composeHooks` to every hook set a run
composes, plugins included. A plugin's limit is `PLUGIN_HOOK_TIMEOUT_MS`
(15 s per hook invocation, `src/lib/plugins/registry.ts`; a declared
`prepareTurn` budget for that point, §1). A slow or throwing
plugin hook never blocks or crashes a run — it contributes nothing to that call
— but it is never silent either: it is logged under `assistant.hooks` naming
the plugin and the hook (`hook afterToolCall of bos-self-heal failed: …`,
`… timed out after 15000 ms`), and recorded as that set's **last error** in
Settings → Hooks (§7). A timed‑out hook's signal aborts, so its work can stop;
if it rejects later with anything but that signal's reason, that is reported
too (`… failed after its 15000 ms timeout: …`); a late result is ignored. A
plugin therefore needs no try/catch of its own around its hook bodies.

**A stop waits for no hook** (067 FR-003). When the run is stopped, every hook
in flight is answered at once — a provider's or preparer's composition throws
the stop, a contribution is nothing — and the run ends `cancelled`, never
`error`, and `onError` is not called. A run already stopped calls no further
in-run hook. A hook that **ignores** its signal cannot hold the run; if it
settles anyway (with anything but an `AbortError`) that is reported — log and
Settings → Hooks — as *hook prepareTurn of roleplay:turn settled after the run
was stopped — it does not honour ctx.signal*. Its leftover work is its own bug,
now visible.

**A run failed by a hook** (a provider's or a preparer's) says who failed in
fields, beside the unchanged sentence (067 FR-004): `run_finished.failure` is
`{ kind: "hook", set, hook, cause, timedOutAfterMs? }` — `cause` the hook's own
message verbatim, or *no answer within <n> ms* for a timeout — and `error` is
*hook <point> of <set> failed: <cause>* (*… timed out after <n> ms* for a
timeout). It is on `Run.failure` for a viewer that attaches late, and on
`onRunFinished`'s summary, so an item's own observer can tell. An app shows
`failure.cause` in its own words and knows the failure is its own from
`failure.set`'s item prefix. The class is `TurnFailedByHookError`.

The built-in plugins are `bos-compaction` (`src/plugins/compaction/`),
`bos-memory` (`src/plugins/memory/`) and `bos-self-heal`
(`src/plugins/self-heal/`). Read `bos-memory`'s
`index.ts` for a working reference implementation of `PluginDefinition`.
`bos-compaction` registers no hooks: it is settings plumbing — the compaction
config, and its Settings → Hooks row. BOS's compactor itself is the **default
implementation of the `compact` provider**, the hook set `bos-compactor`
(`run-hooks.ts`), selected for every owner and run kind (060 FR-021); an item's
`compact` replaces it where its scope applies, and falls back to it when it
fails or **declines** (returns `undefined` — 067 A-1). `bos-compaction`'s Active
toggle is honoured by `readCompactionConfig()` itself — switched off
(`plugins.json` `disabled`), BOS's compactor passes the conversation through —
and its position in the list changes nothing
(`tests/assistant/compaction-toggle.test.ts`). `bos-memory` registers
`hooks: {}` as well: both are composed into a chat run and do nothing there.

---

## 2. Plugin manifest (`plugin.json` / `PluginManifest`)

```ts
interface PluginManifest {
  id: string;                    // e.g. "bos-compaction"; an item's set: "<itemId>:<setId>"
  name: string;
  version: string;
  type: "server-plugin";         // the only type today
  provides: PluginHookType[];    // which hooks this plugin implements
  configSchema?: Record<string, unknown>;   // JSON Schema, rendered in Settings
  entry?: string;                 // default "index.js"
  configApp?: string;
  settingsRegistration?: { label: string; icon?: string; order?: number; description?: string };
  description?: string;
  author?: string;
  homepage?: string;
}
```

A `PluginDefinition` (the runtime object passed to `registerPlugin()`) pairs a
manifest with the actual hook implementations plus optional
`initialize(context)` / `dispose()` / `getConfig()` / `setConfig(config)`, and
two optional fields (057):

- `scope?: HookScope` — where its hooks apply (§4). Absent: `DEFAULT_HOOK_SCOPE`.
- `source?: { kind: "item"; itemId; setId }` — set for an item's hook set.
  Absent means built into BOS.

`PluginContext` gives a plugin `dataDir`, `readTranscript(conversationId)`, and
`log()`. There is no file API: a plugin writes its own state with
`writeFileAtomic` under its directory, like every other writer under `data/`.
(An item's plugin has `sdk.data` instead — [Item plugins](item-plugins.md#4-sdkdata--the-items-own-data).)

---

## 3. Registry & lifecycle

`src/lib/plugins/registry.ts` — a `globalThis`-backed singleton
(`__bosPluginRegistry`, same hot-reload-safety pattern as the service registry):

- `registerPlugin(def)` — register/replace by id.
- `unregisterPlugin(id)` — disposes the plugin if it was started, then removes
  it and clears its last error; a `dispose()` error is rethrown after the removal.
- `listPlugins()` — every registered plugin, active or not, in registration
  order. This is the Settings view; a run never uses it.
- `activePlugins()` — the plugins switched on in Settings → Hooks, in the
  order configured there (`plugins.json` `active`). An id in `active` that is
  not registered in this process is skipped.
- `pluginHookSets(plugins)` — one named hook set per plugin that has hooks,
  `{ id: manifest.id, hooks, limitMs: PLUGIN_HOOK_TIMEOUT_MS, scope? }`, in the
  given order. It composes nothing itself: `selectRunHooks` filters the sets by
  scope and passes them to `composeHooks` (§4), where `beforeToolCall`
  short-circuits on the first set that returns a deny decision.
- `initializeActivePlugins()` — the boot step `plugin-initialize`
  (`src/lib/boot/steps.ts`): starts every active plugin; one that cannot start
  is logged with its cause and recorded as its last error, and the others still
  start.

`src/lib/plugins/legacy-config.ts` holds the one-time legacy-config migration
(`data/config/compaction.json` / `memoryLoops.json` → `data/config/plugins.json`,
gated by a `.plugins-migrated` marker). Only a *missing* legacy file counts as
absent; an unreadable one fails the migration, which is then retried on the
next boot instead of being marked done
(`tests/assistant/plugin-legacy-config.test.ts`).

**The built-ins are listed once**, in `src/plugins/builtins.ts`: importing it
imports each built-in's `init.ts`, which calls `registerPlugin(def)` as a side
effect, and its ids are `BUILTIN_PLUGIN_IDS` (`src/plugins/builtin-ids.ts`,
side-effect free). The boot step `builtin-plugins`, `src/app/api/plugins/route.ts`
and `src/app/api/assistant/runs/route.ts` all import `@/plugins/builtins`, so the
registry is populated whichever loads first; `ensureDefaultPlugins` reads the ids.
Before 057 that list was written four times and two routes had dropped
self-heal from theirs.

An item's hook sets enter the same registry when its plugin loads, and leave it
when it unloads (§5).

---

## 4. Scopes and the one selection function

Every hook set has a **scope**: which conversation owners and which run kinds it
applies to (057 FR-006). The types are in `src/lib/assistant/hooks.ts`
(framework-free):

```ts
const RUN_KINDS = ["chat", "named-delegation", "ephemeral-delegation", "surface-delegation", "headless"];
interface HookScope { owners: "any" | ConversationOwner[]; runKinds: RunKind[]; reason?: string }
const DEFAULT_HOOK_SCOPE: HookScope = { owners: ["bos"], runKinds: ["chat"] };
function scopeApplies(scope: HookScope, owner: ConversationOwner, kind: RunKind): boolean;
function normalizeScope(decl: HookScopeDeclaration | undefined, itemId?: string): HookScope;
```

- **A set with no scope gets `DEFAULT_HOOK_SCOPE`** — BOS-owned chat runs,
  exactly where hooks applied before 057 (FR-007).
- `normalizeScope` turns an item's declaration into a scope: each missing field
  falls back to the default on its own, `"self"` becomes `{ item: itemId }`, and
  an unknown run kind or owner is refused by name.
- `reason` is an optional sentence a built-in may give; Settings → Hooks shows it.
- Scopes are declared in code by whoever registers the set. Nothing in Settings
  edits one.

**The owner** is `ownerOf(conversationId)` (`src/os/chats-dir.ts`):
`app.<itemId>.<uuid>` is owned by that item, anything else — every id BOS mints,
and the empty id a headless run without a conversation passes — by `"bos"`. It
is pure, so it is only as trustworthy as the id. Until 058 records who owns a
conversation, the external starters refuse an app-owned id with 403
(`assertConversationIdUsable`, in `POST /api/assistant/runs` and
`/api/subagents/delegate`); in-process starters are not refused
(`tests/assistant/reserved-conversation-ids.test.ts`).

**The run kinds and their starters.** Every starter that runs an agent loop asks
the one selection function for its hooks:

| Starter | `runKind` | `agentId` in the hook context |
|---|---|---|
| `startAssistantRun` (`start-run.ts`) — chat, gitops reconcile, conflict-session relaunch | `chat` | the run's agent |
| `runInnerLoop` (`inner-loop.ts`) via `runLocalDelegation` — named | `named-delegation` | the **delegated** agent |
| same — ephemeral / surface | `ephemeral-delegation` / `surface-delegation` | the parent's (these agents have no persisted id) |
| `runLocalHeadless` (`subagents/runner.ts`) | `headless` | the agent |
| a `type:"claude"` delegation (`runClaudeAgent`) | — | no agent loop, no hooks |

A delegation runs inside its parent's conversation, so it is selected with the
parent's `runId` and `conversationId`, and has the parent's owner.

**`selectRunHooks(req)`** (`src/lib/assistant/run-hooks.ts`) is the one
selection:

1. `owner = ownerOf(req.conversationId)`;
2. candidates, in a fixed order: the feature-branch set (`feature-branch`, an
   `extendSystemPrompt` note naming the conversation's active feature branch),
   the global sets (`globalRunHooks()`, e.g. `voice-mode`), then
   `pluginHookSets(await activePlugins())` in the order set in Settings;
3. each candidate is kept when `scopeApplies(set.scope ?? DEFAULT_HOOK_SCOPE, owner, req.runKind)`;
4. the per-run sets an in-process starter passes (`perRun`) are added last,
   unfiltered;
5. it returns `ScopedHooks { hooks, context, sets }` — the composed hooks with
   the context they run under. The loop takes the two together
   (`AgentLoopDeps.hooks`), so no starter can pass hooks without their context.

Every failure goes to `reportHookFailure`: the log, and — for a registered
plugin — its last error (§7). `tests/assistant/one-hook-selection.test.ts`
pins that every starter goes through it.

**Where BOS's own sets reach** (`tests/assistant/builtin-hook-reach.test.ts`) —
the same as before 057, because none of them declares more than the default:

| Set (hook points) | chat | named | ephemeral | surface | headless |
|---|---|---|---|---|---|
| `feature-branch` (`extendSystemPrompt`) | ✓ | – | – | – | – |
| `voice-mode` (`extendSystemPrompt`) | ✓ | – | – | – | – |
| `bos-compaction`, `bos-memory` (none) | composed, inert | – | – | – | – |
| `bos-self-heal` (`afterToolCall`, `onError`) | ✓ | – | – | – | – (FR-009) |
| per-run sets | ✓ | n/a | n/a | n/a | n/a |
| an item's set, no scope | BOS-owned chat only | – | – | – | – |
| an item's set, declared scope | per its scope | per its scope | per its scope | per its scope | per its scope |

`bos-self-heal` declares its scope with a reason — never a headless run, because
the healing pipeline runs headless and must not trigger itself
([Self-healing §10](../self-healing/self-healing.md#10-re-entrancy-fr-025-adr-4)).

---

## 5. Item hook sets

An installed item's plugin declares hook sets with `sdk.registerHooks(...)`
([Item plugins §3](item-plugins.md#3-hook-sets--sdkregisterhooks)). Each one is
an ordinary `PluginDefinition` in the one registry (057 ADR-1):

- `manifest.id = "<itemId>:<setId>"` (an item id cannot contain `:`, a built-in
  id has none), `manifest.name = name ?? setId`, `manifest.version` = the item's
  plugin manifest version, `manifest.provides` = the hook points it declares;
- `scope = normalizeScope(decl.scope, itemId)`;
- `budgets = { prepareTurn }` when it declared one (067) — validated at
  registration (a budget for another point, an undeclared `prepareTurn`, a
  non-integer, ≤ 0, or above 600 000 ms is refused by name and the load fails),
  copied into the run's `HookSet` by `pluginHookSets`, and shown in Settings →
  Hooks (`PluginStatus.budgets`: the *Prepares* chip reads `prepareTurn · up to
  5 min`);
- `source = { kind: "item", itemId, setId }`.

Settings → Hooks lists it as `<item> · <name>`. It has no `configSchema`: an
item's settings belong on its own Settings page (§10).

**Switched on at install, after the built-ins** (FR-005b). When the plugin's
`activate()` has resolved, the loader calls `enableItemHookSets(ids)`
(`src/lib/plugins/settings.ts`): each id that is in neither `active` nor
`disabled` is appended to `active`. `ensureDefaultPlugins` places built-ins at
the front, so they stay ahead. A set the user switched off stays off across
reinstalls, and uninstall does not edit `plugins.json` — a reinstall or an
update comes back in the same order and state. A `plugins.json` that cannot be
written fails the load with its cause.

**Released on unload.** Every set is in the plugin's ledger; unload removes each
with `unregisterPlugin`, which also clears its last error. A failure that arrives
later for a removed set is still logged, and the page has no row for it.

---

## 6. Config & persistence

- `dataDir()/config/plugins.json` — `{ active: string[], disabled?: string[], config: Record<id, Record<string, unknown>> }`.
  `active` is both the enabled-set AND the execution order. `disabled` records
  the plugins the user explicitly switched off; files written before it existed
  simply lack it (= nothing disabled).
- **One writer.** Every read-modify-write of `plugins.json` goes through
  `updatePluginsConfig(mutate)` (`src/lib/plugins/registry.ts`), queued on the
  process-wide write queue under `plugins-config:<dataDir>`. Its callers are
  `savePluginSettings`, `setPluginOrder`, `ensureDefaultPlugins`,
  `enableItemHookSets` (the item plugin loader), `patchPluginConfig` (the
  compaction tab, the memory plugin) and the legacy migration; the whole-file
  `writePluginsConfig` runs on the same key. The loader writes this file from
  install routes beside the Settings routes, so without the queue two writes
  could interleave and lose a change
  (`tests/assistant/plugins-config-writers.test.ts`).
- Per-plugin config is validated against `configSchema` and rendered generically
  in Settings (`src/components/apps/settings/hooks/SchemaConfigForm.tsx` —
  string/number/boolean/enum fields, no custom `configApp` component lookup
  exists yet).
- `src/lib/plugins/settings.ts` — `getPluginsForSettings()`, `savePluginSettings()`,
  `setPluginOrder()`, `enableItemHookSets()`, `ensureDefaultPlugins()` (activates
  `bos-compaction`, `bos-memory` and `bos-self-heal` the first time they are
  seen). `ensureDefaultPlugins` runs on every Settings → Hooks load and once per
  process from the runs route, so it skips anything in `disabled`: a default
  plugin the user switched off stays off
  (`tests/assistant/plugin-default-toggle.test.ts`). A default is started before
  it is recorded as on; one that cannot start stays off and the next load tries
  again.
- Toggling runs the plugin's lifecycle live. Switching **on** calls
  `initialize()` *before* the plugin is saved as active: a plugin that cannot
  start is not recorded as on, and `PATCH /api/plugins` fails with the cause.
  Switching **off** is saved first (the hooks stop whatever happens) and a
  `dispose()` failure is then reported the same way. A failed start is retried
  on the next switch-on (`tests/assistant/plugin-lifecycle-errors.test.ts`).
  Every lifecycle failure is also recorded as the plugin's last error.
- **A reorder switches nothing on or off** (FR-010).
  `setPluginOrder(orderedIds)` makes `active` the listed ids that are already
  active, in that order, followed by any active id the list left out; an
  inactive or unknown id is ignored. `savePluginSettings(id, { order })` moves an
  active set within `active` only; on an inactive set it is refused with
  `PluginSettingsRefusedError` ("an inactive hook has no run position — switch it
  on first"), which the route answers with 400
  (`tests/assistant/plugin-order.test.ts`).

---

## 7. Last error and load failures

**Last error** — `src/lib/plugins/status.ts` keeps each set's most recent
failure, `{ what, cause, at }`, on `globalThis.__bosHookSetLastErrors`:

- `recordHookFailure(failure)` — from the hook guard, through
  `reportHookFailure`, for a registered plugin only. `what` is
  `"<hook> failed"`, `"<hook> timed out after <n> ms"` or
  `"<hook> failed after its <n> ms timeout"`; `cause` is
  `"<Error.name>: <message>"`, or `"no answer within <n> ms"` for a timeout.
- `recordLifecycleFailure(id, "initialize()" | "dispose()" | "setConfig()", cause)`
  — from a Settings toggle or save, from `ensureDefaultPlugins`, and from the
  boot step `plugin-initialize`.

Only the latest failure per set is kept, in memory and per process: a restart
clears it. `unregisterPlugin` clears it too
(`tests/assistant/hook-set-status.test.ts`).

**Item plugin load failures** (FR-004) — `src/lib/bos-plugins/loader.ts` keeps
`globalThis.__bosItemPluginLoadFailures`, `itemId → { error, at, during }`, read
through `listItemPluginLoadFailures()`:

- `during: "boot"` — written by `loadAllPlugins` (the boot step `item-plugins`);
- `during: "update"` — written by `reloadItemPlugin`, when an installed item's
  new code does not load. The item stays installed with its plugin unloaded.

A successful load and an uninstall clear it. A **fresh** install that fails is
not recorded: that install fails with the cause and the link is removed, so there
is no installed item to show it on. A plugin refused for lack of consent fails
its load like any other, with the consent error as its cause
([Item plugins §9](item-plugins.md#9-consent-for-server-code)).

---

## 8. API routes

| Route | Methods | Purpose |
|---|---|---|
| `/api/plugins` | GET | `{ plugins: PluginStatus[], loadFailures: ItemPluginLoadFailureView[] }` — every registered set in run order, and every item whose plugin failed to load |
| `/api/plugins` | PATCH | `{ pluginId, active?, config?, order? }` — toggle, reconfigure, or move one active set |
| `/api/plugins` | PUT | `{ orderedIds: string[] }` — the run order (drag-to-reorder in Settings) |

The route is a thin delegate over `src/lib/plugins/settings.ts`. It reads the body
with `readJsonBody` and checks its types, so a malformed body is a 400, not a
500: `pluginId` a non-empty string, `active` a boolean, `order` an integer of 0 or
more, `config` an object, `orderedIds` a list of strings. A
`PluginSettingsRefusedError` is a 400 too; any other failure is logged under
`plugins.api` and answered 500 with its cause
(`tests/assistant/plugins-route-bodies.test.ts`,
`tests/assistant/plugins-route-load-failures.test.ts`).

`PluginStatus` (`src/lib/plugins/types.ts`) carries `source` (built in, or an
item with its display name), `hookPoints` (`[]` = settings and background work
only), the resolved `scope`, `ownerNames` for the items its scope names, and
`lastError`.

---

## 9. Settings UI

**Settings → Hooks** — `src/components/apps/settings/HooksTab.tsx` (data,
requests, errors; registered as namespace `"hooks"` in
`src/lib/config/registry.ts`), with `settings/hooks/HookList.tsx`,
`HookDetail.tsx` and the pure `scope-text.ts` (a `PluginStatus` → the scope
chips and sentences, so the row and the detail can never describe one set two
ways).

- The list is in **run order**: the active sets with a drag grip, then the
  inactive ones without one (an inactive set has no run position), then a
  **Failed** row per item whose plugin failed to load, with nothing to toggle.
  "Dragging never switches a hook on or off."
- Each row: the name (`<item> · <set>` for an item's set), the Active/Inactive
  toggle, a red dot when the set has a last error, and its scope line.
- The detail: where it comes from ("Built into BOS", or "From the item …"), its
  hook points, **Applies to** (conversations and run kinds, plus the scope's
  reason or what it never reaches), **Last error** ("The most recent failure,
  kept until BOS restarts.", or "No errors since BOS started."), and the
  `configSchema` form. A failed load shows when it failed (at boot, or after an
  update) and the cause.

Every request's failure is shown above the list with the server's cause — a
refused toggle does not just flip back, and a failed load does not read as
"nothing installed" (`e2e/settings-hooks-services.spec.ts`,
`e2e/057-settings-hooks.spec.ts`). Services have their own page,
Settings → Services ([Service Daemons](../apps/services.md)). The pipeline's
state stays in `data/config/plugins.json`; the page's namespace is only its place
in Settings.

---

## 10. Item plugins: a Settings panel

An item's `plugin/` facet (`src/lib/bos-plugins/`) can add a page to Settings with
`sdk.registerSettingsPanel({ pluginId, label, icon, order, configSchema,
secretFields })`, where `pluginId` must be its own item id. Its values live in
the config namespace `plugin:<pluginId>` (`data/config/plugin:<id>.json`), read
and patched by the plugin through `sdk.readConfig(id)` /
`sdk.patchConfig(id, patch)`. The page is the generic `ConfigForm`, built from
`configSchema.properties` by `buildPluginFields` (`src/lib/config/registry.ts`):

| Property | Renders as |
|---|---|
| `type: "string"` / `"number"` / `"boolean"` | a text box / number box / checkbox |
| `enum: [...]` | a select of exactly those choices |
| `optionsEndpoint: "/api/plugin/<id>/…"` | a select whose choices are fetched when the page opens, and again after each save. A saved value the answer does not list stays the field's value but is drawn `<value> (not in list)`, disabled, the select amber — it is not offered as a choice (`select-choices.ts`). A list that failed to load shows its error and says nothing about the value |
| `default` | the field's placeholder — what the plugin uses while the field is blank |
| `title`, `description` | the label and the help text |
| `resets: ["<field>", …]` | not drawn: when a save changes this field's **stored** value, core clears the listed fields **in the same save**, unless that save changes them too (070 FR-020). Blank and not stored are one value, "not set", and are never read as the `default`: a default can move between versions, so an item whose default moved records the move itself, on activation (higgs-tts 0.3.1). A listed field the patch only carries unchanged — a client that saves the whole panel — is cleared. higgs-tts's Server API resets its Voice — a new server has other voices. A `resets` naming no field of the panel is refused at registration |

Two things a plugin must handle itself: a number field saves its value as a
**string** (coerce it), and a blank field means "use the default" — the form
never writes defaults into the file. A checkbox cannot show a default of
`true` (unset reads as unchecked), so prefer a default‑false setting or a text
field (`tests/config/plugin-settings-schema.test.ts`).

The save is core's — the generic config route through the panel's synthesized
registration, `updateNamespace` deciding from the stored values inside one turn
of the namespace's write queue (`tests/config/plugin-settings-resets.test.ts`).
The plugin has no hook into it, which is why `resets` is declared.

**Save sends only the fields edited on the page**, and the Settings window
re-reads a page when it is opened: one namespace can be open on two pages — an
item that registers a voice engine has its panel drawn in Settings → Voice too
([voice mode](../features/voice-mode.md)) — or changed by the assistant, and a form
that sent every value it had loaded wrote the old ones back over the change.

---

## 11. Known limitations

- No custom `configApp` component resolution — every plugin gets the generic
  schema-driven form.
- An item's set scoped to its own conversations (`owners: ["self"]`) runs in no
  run an outside caller can start until 058: the external starters refuse
  `app.<item>.<uuid>` ids (§4). Such a set registers, shows and toggles; only an
  in-process starter reaches it.
