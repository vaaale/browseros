# Assistant subsystem: overview

Chat Markdown renders external HTTP(S) images through `GET /api/media-proxy?scope=chat&src=…`.
This mode uses `fetchPublic` for DNS and redirect checks, forwards no browser credentials or
referrer, and relays only inert images other than SVG. The chat renderer permits BOS raw-file
image URLs directly but not arbitrary relative URLs, including the LAN-capable Web View proxy.

The assistant runs on **server‑owned runs** (v2): a conversation's agent loop lives
on the server, and browsers are viewers that also execute frontend (client‑bound)
tools. CopilotKit is no longer on the chat path (it survives only as a markdown
renderer). Full design: `docs/plans/2026-07-11-assistant-v2-server-runs.md`. See also
[Actions & tools](actions-and-tools.md), [Sub‑agents](sub-agents-and-delegation.md),
and the [Assistant API](api/assistant-api.md).

---

## Request flow (server‑owned runs)

1. **`src/components/agent/v2/AssistantChatV2.tsx`** is the embeddable chat. It
   mounts `FrontendToolsV2` (binds client tool handlers), renders `MessageListV2`
   from a per‑conversation store, and `ChatInputV2`. The Assistant app
   (`src/apps/chat`) and Build Studio embed it; surface‑scoped tools are passed via
   the `tools` prop. `MessageListV2`'s stick‑to‑bottom behavior (pinned lists
   follow resizes/new content; scrolled‑up lists are left alone) is driven by a
   `ResizeObserver` whose callback defers its `scrollTop` write to the next
   animation frame instead of writing synchronously inside the callback — the
   canonical trigger for the browser's benign "ResizeObserver loop" notification
   — via the pure decision helper in `stick-to-bottom.ts` (033-fix-pane-resize).
   Since this component is shared, that fix benefits every app embedding it.
   `ChatInputV2` is resizable by hand from a grip on its top edge, as Role
   Play's composer is — the grip is a `ResizeHandle` on the y axis, BOS's one
   drag mechanism. The height dragged to becomes the box's floor, and on its
   own it grows to at most half its parent column (`MAX_SHARE`). The rule is the
   pure `composer-size.ts` (`composerHeight`, `floorFor`); the floor lives for
   the component's lifetime and is not persisted. A `ResizeObserver` on the
   parent column re-fits the box when the chat's window is resized. The message
   list above stays pinned while the box grows through the same stick‑to‑bottom
   observer. **`fit()` holds the composer's height while it measures** the text
   at `height: auto`, and reads the cap before: any layout with the box
   collapsed showed the list taller, Chrome could clamp the list's `scrollTop`
   to that taller list's end, and the end of the conversation ended up under
   the box — and the clamp's scroll event unpinned the list
   (`e2e/assistant-composer-resize.spec.ts` asserts no layout read sees the
   list grow mid-measure).
2. **Start a run** — `POST /api/assistant/runs { conversationId, agentId, message?,
   editOfMessageId?, surfaceTools?, attachments?, mode?, generation?, instruction?,
   keepPartialOnStop? }` ([runs API](api/assistant-api.md)) →
   `src/lib/assistant/start-run.ts`. The
   **RunManager** (`run-manager.ts`, a `globalThis` singleton) owns one active run
   per conversation, an append‑only event log, and an `AbortController`. This
   route is also the authoritative read‑only gate for **archived** conversations
   (038): if the conversation's metadata has `archived: true` it returns **409**
   before any run starts — every send path (textarea, Enter, edit‑resubmit,
   voice) funnels through here, so the client's locked composer is UX only.
3. **The loop** (`agent-loop.ts`) saves the user's message, then — once per
   run, before anything composes the prompt — runs every selected set's
   **`prepareTurn`** (067: long work the reply needs first, e.g. a re-index,
   under its set's declared budget; its progress reaches viewers as
   `turn_preparing { set, text? }` events, drawn by the Assistant as
   **Preparing… <text>** until the first `step_started`), then composes
   instructions, then per step: streams a
   model turn (`model-turn.ts`: compaction via `compaction/v2.ts`, then the one
   model call, `src/lib/agent/model-call/` — see [Model calls](#model-calls-srclibagentmodel-call)), gates tools (`gate.ts` + `tools.ts` `visibleTools`), and
   executes tool calls — **server** tools inline (`tools/server/*` + the registry in
   `registry.ts`), **frontend** tools dispatched to an attached browser. Every tool
   failure/timeout/cancel returns to the model as an in‑band `Error: …` result.
   Adjacent `parallelSafe` calls run concurrently as one batch (`batchToolCalls`),
   and each call's **terminal event is emitted as that call settles** — completion
   order, which is what flips the chat cards individually instead of in one burst
   after the slowest call (045 US1 / ADR-1). The two orderings are deliberately
   decoupled: the `tool_result`/`tool_cancelled` events follow completion order,
   while the trailing persistence loop writes the tool *messages* (and fires
   `afterToolCall`) in the **original call order**, so the persisted transcript —
   and any replay/reload of it — is deterministic regardless of live timing
   (FR-002/FR-009). Settle-time is the single terminal-emission authority: a
   `settled` set de-dupes so a cancelled call emits `tool_cancelled` exactly once
   (the trailing loop must never re-emit a terminal event).
4. **The browser** attaches to `GET /api/assistant/runs/[id]/events?since=` (NDJSON;
   replay + live tail), renders events, and for `tool_call{execution:"frontend"}`
   runs the bound handler through the existing tool kernel and POSTs the result to
   `.../tool-results` (first claim wins). **Stop** = `POST .../cancel` (a server‑side
   fact). The loop is the single writer of the transcript (`conversation-store.ts`).
   Only a *missing* chat file reads as a new conversation; a file that exists but
   cannot be read or parsed fails the run and is left untouched, because every
   writer there treats "absent" as "create a fresh file"
   (`tests/assistant/conversation-store-unreadable.test.ts`). Where conversations
   live is decided once, in `src/os/chats-dir.ts` (`CHATS_DIR`,
   `conversationPath(id)`) — no other module spells the path
   (`tests/os/chats-dir-single-source.test.ts`); every server-side read goes
   through the store's `readConversationFile`, and every write — including
   `patchConversation`'s conflict-session and agent bindings — through its
   per-conversation write queue — and, inside that queue, the **cross-process
   lock** (063): base and a preview are two processes sharing these files, and
   no in-process queue can order them. A read-modify-write that cannot take
   the lock in time fails naming the holder, rather than waiting forever or
   proceeding anyway.

   A run claims the conversation for its lifetime (`conversations/<id>.run`),
   so "is a run active?" is answerable across processes. Ask
   `conversationRunActive` at any decision that could overwrite — starting a
   run, truncating, deleting a turn, editing a message.
   `runManager().activeInThisProcess` is the cheap, local answer, and is named
   for what it can actually tell you: a "no" is only ever optimistic about
   another process's run, which is fine for a status badge and wrong for a
   write. `ifRunning: "cancel"` degrades to *refuse* for a run owned by
   another process — there is no run object to abort there, and reporting a
   cancel that did not happen would be a lie.
5. **Steering a run already in flight** (049) — see
   [Mid‑run steering](#mid-run-steering-049) below. `mode: "steer"` on the same
   POST enqueues the message into the live run instead of returning 409.
7. **Run hooks** (`hooks.ts`) are the interception seam:
   `prepareTurn` / `composeSystemPrompt` / `injectContext` / `extendSystemPrompt` /
   `beforeToolCall` / `afterToolCall` / `afterRun` / `onRunFinished` / `onError`. Each has a
   **class** (`HOOK_CLASSES`, 060, 067) that decides what its failure does: a
   *preparer* (`prepareTurn`, every set's in order) or a *provider* — there is
   exactly one per scope — fails the run, while a *contributor* or *observer* is
   contained and reported. A run failed by a hook carries, on `run_finished`,
   `failure: { kind: "hook", set, hook, cause, timedOutAfterMs? }` beside the
   `error` sentence (067 FR-004; kept as `Run.failure`). Every hook gets a
   `HookContext` —
   `{ runId, conversationId, agentId, owner, runKind, generation?, sets, signal }`
   (057, 067): `sets` names the hook sets selected for the run, `signal` is the
   invocation's own — aborted by the run's stop or its own limit; a stopped run
   ends `cancelled` without waiting for any hook. `owner` is
   `ownerOf(conversationId)` (`src/os/chats-dir.ts` — `"bos"`, or the item an
   `app.<item>.<uuid>` id names), `runKind` one of `RUN_KINDS` (`chat`,
   `named-delegation`, `ephemeral-delegation`, `surface-delegation`,
   `headless`). Hooks are chosen by **one selection function**,
   `selectRunHooks` (`run-hooks.ts`), which every starter that runs an agent
   loop calls: `startAssistantRun` (`chat`), `runInnerLoop` for delegations (the
   three delegation kinds), and the headless runner `runLocalHeadless`
   (`headless`). It takes every contributor as one **named hook set** —
   `{ id, hooks, limitMs, scope? }` — in a fixed order: the
   active‑feature‑branch prompt note (`feature-branch`), the global sets
   (`registerRunHooks`, e.g. `voice-mode`), one set per active plugin
   (`pluginHookSets`, see [plugin pipeline](../plugins/plugin-pipeline.md)). It
   keeps each set whose scope applies to this run's owner and kind (no scope =
   BOS-owned chat runs only, `DEFAULT_HOOK_SCOPE`), then adds the run's own
   `hooks`, and returns the composed hooks together with their context (`ScopedHooks`), which
   is what the loop takes, so no starter can pass one without the other.
   Because the owner comes from the id, `POST /api/assistant/runs` refuses an
   `app.<item>.<uuid>` conversation id with 403 until 058 records who owns a
   conversation (`assertConversationIdUsable`). `composeHooks` runs every hook invocation through
   **one guard** (`runHook`) under its set's limit — `RUN_HOOK_TIMEOUT_MS`
   (10 s) for BOS's own sets, `PLUGIN_HOOK_TIMEOUT_MS` (15 s) for plugins. A
   hook that throws, rejects or overruns contributes nothing and the run
   carries on, but it is never silent: it is logged under `assistant.hooks` as
   `hook <point> of <set> failed: …`, `… timed out after <n> ms`, or — when a
   timed‑out hook rejects later — `… failed after its <n> ms timeout: …` (or,
   after a Stop, `… settled after the run was stopped — it does not honour
   ctx.signal`) — and, for a plugin, kept as its last error in Settings → Hooks.
   A viewer that throws on an event is logged under `assistant.run` with its
   cause; the run and the other viewers go on (067 A-5).

---

## Mid‑run steering (049)

A user can add information to a conversation **while its run is still going** —
"try searching for X instead of Y" — and have it fold into the current task
rather than start a new one.

- **One funnel, one extra field.** `POST /api/assistant/runs` takes an optional
  `mode: "steer"`. There is deliberately no second endpoint, so the archived‑
  conversation gate and validation above cover steering unchanged (ADR‑1).
- **Per‑run inbox.** `RunManager` gains `Run.inbox`, mirroring `pendingFrontend`:
  `enqueueInjection` pushes and `drainInbox`/`closeInbox` take. It lives on the
  **run**, not on a viewer, which is the whole of why a steer sent from a second
  window reaches a conversation running in the first.
- **Drained between steps.** `agent-loop.ts` calls `drainInjections` at the top of
  each step — after the previous step's last **settled** tool result and before
  the next model turn — and appends each message to both the persisted transcript
  and the model's context. Appending at the step boundary is what makes replay
  deterministic: when a message arrived inside the step no longer changes where it
  ends up. An injection never aborts a streaming turn or a running tool call.
- **Plain user message, no wrapper** (ADR‑2). It carries `ChatMessage.injected`,
  which is what renders the "Steering" tag — on a reload as well as live.
- **Announced at enqueue, persisted at drain** (ADR‑4). `enqueueInjection` emits
  `injected_message` immediately so every attached viewer renders it at once; the
  drain must **not** re‑emit a `message` event for it or live viewers render it
  twice. Both the event case and the `message` case de‑dup by message id.
- **Nothing is dropped.** The loop's exit path calls `closeInjections`, which
  takes the remainder *and* shuts the inbox atomically — so a message accepted
  after the last step boundary is still persisted (as an ordinary queued user
  message), and one that arrives after that is refused rather than swallowed.
  `startAssistantRun` turns a refusal into "the run has stopped; start a new one".
- **Unchanged defaults.** A plain send (no `mode`) into an active run is still a
  409, and `editOfMessageId` still auto‑cancels and restarts — cancelled and
  **settled** (`settleRunFor`), then cut through the one `truncateAt` before the
  new run starts (059 FR‑021), so the cut is reported to its observers like any
  other. `mode` is orthogonal to `editOfMessageId`.

## Concurrent conversations: running indicator & finish notification (049)

The engine has always supported N detached per‑conversation runs; what the UI
lacked was any way to see them.

- `GET /api/assistant/runs?all=1` → `{ activeRuns: [{ runId, conversationId,
  agentId, startedAt }] }`, an in‑memory scan of `RunManager.listActive()`.
- `src/lib/assistant/client/active-runs.ts` polls it (2s while anything is
  running, 5s idle, skipped while the tab is hidden, refreshed on focus) and
  **diffs**: a conversation that leaves the set has finished. Attached viewers
  additionally push `noteRunStarted`/`noteRunFinished` so the conversation you
  are driving flips instantly; the poll stays the authority.
- The diff — not the event stream — is what detects a **background** completion,
  because a background run is by definition one no viewer is attached to.
- `ConversationPanel` draws the green dot from that set; `BackgroundRunToasts`
  (mounted once by `Desktop`, since the chat window may well be closed) renders
  the finish notification. `markViewing` suppresses the toast for a conversation
  currently on screen in any embedder.

---

## Conversation model

One JSON file per chat at `/Documents/Chats/<id>.json` (user VFS): metadata +
the full message array. Metadata fields: `id`, `title`, `createdAt`, `agentId`
(the sole partition key; legacy `group` is migrated on read), optional
`activeFeatureBranch`, and optional **`archived`** (boolean, missing = `false`
— additive, no migration; 038‑conversation‑archive).

- The **client store** (`src/lib/agent/conversations.ts`) is a module‑level
  `useSyncExternalStore` singleton shared by every built‑in window (Assistant's
  `ConversationPanel`, Build Studio's `ConversationSelector`, `ChatInputV2`), so
  a metadata change in one app re‑renders the others without any event bus.
  It always returns the FULL list — each surface splits default vs. archived
  itself, so the active conversation object stays reachable even when archived.
- **A composer with no conversation yet sends to `conversationForSend(agentId)`**,
  which waits for the list to load and returns the agent's active conversation,
  creating one only when there is none. It used to create one outright, so a
  send in the first moments after a chat opened — a steer from a second window
  (049 FR-014), a voice auto-submit — landed in a new, empty conversation instead
  of the running one on screen (`e2e/049-chat-steering.spec.ts`, US3).
- **Metadata writes are queue‑serialized**: `archived` persists via
  `PATCH /api/assistant/conversations/[id]/archive`, `title` and `agentId` via
  `PATCH /api/assistant/conversations/[id]`, the branch via
  `PATCH /api/assistant/feature-branches` — all into `patchConversationMeta`
  (`src/lib/assistant/conversation-store.ts`), which shares the
  per‑conversation `enqueuePerKey` critical section with the loop's transcript
  saves. Never write conversation metadata through a plain VFS write — that
  raced the loop and silently reverted `activeFeatureBranch` edits once, and a
  rename written that way wiped the conversation's messages whenever its read
  failed.
- **Archived semantics**: hidden from default lists, shown in each surface's
  always‑visible *Archived* section, read‑only (409 from the runs route)
  until unarchived. Archiving never deletes anything and does not change
  which conversation is active; archiving the open conversation leaves it
  open with a locked composer.

### Reply versions — alternatives (064)

A **turn** is a user message and its **reply**: every message after it up to
the next user message (an assistant message with tool calls, the tool results,
the final answer — one reply). A Regenerate **keeps** the reply it replaces as
an inactive **version** of the same turn, from every surface (the Assistant's
Regenerate, the error card's Retry on a turn with versions, an app's
`assistant:start-run`). A reply that ends in an error card, or is empty, is not
a version: it is replaced, never kept (C-4). There is no cap; a version goes
only when its owner deletes it, or with its turn.

- **The transcript stays one list.** `messages` always holds the **active**
  version of every turn, so the model, compaction, hooks, export and an older
  BOS see one honest transcript and none of the inactive ones. Those live in
  the same file under one top‑level key, `alternatives`
  (`{ v: 1, turns: { <user message id>: { order, inactive: { <reply id>: ChatMessage[] } } } }`),
  absent when nothing was ever kept. A reply's id is its first message's id.
- **No active pointer.** Which version is active *is* what the transcript
  holds; an "active" field beside it would be a second value with an invariant
  every older writer would break. `reconcile` (`src/lib/assistant/alternatives.ts`,
  framework‑free — the Assistant draws `‹ n / m ›` from the same module's
  `viewOf`) brings the record back in line on every read and write: an entry
  whose turn is gone is dropped, the transcript's reply joins `order`, an id
  that is neither inactive nor the transcript's leaves it. An older BOS's
  Regenerate destroys the active version, as it always did, and the kept ones
  survive (`tests/assistant/alternatives-old-reader.test.ts` runs the code of
  `4aa25957d` on such a file).
- **One cut, one writer.** Keeping happens inside the cut — `truncateAt(…, {
  keep: "alternative" })`, set by `startAssistantRun`'s regenerate branch
  only — in the same critical section and the same atomic write. Every cut
  drops the versions of the turns it removes (an edit, Delete last turn, an
  item's `truncate`). `switchAlternative` / `deleteAlternative` sit beside it:
  the **last** turn only (C-1), refused while a run is active here or in
  another process, and never a turn's last version. An older turn's versions
  are kept, frozen; Delete last turn makes it the last again and they switch
  again (C-2).
- **One observer registry**, `onConversationChanged`, carries `truncated`
  (with `keptAs` when the cut reply was moved, not lost, and
  `alternativesRemoved`), `switched` and `deleted` — after the write, outside
  the lock. Items reach it through `sdk.conversations.onTruncate` /
  `.onAlternatives` ([item plugins](../plugins/item-plugins.md)).
- **`alternatives` is not metadata**: `patchConversationMeta` and
  `createConversation({ meta })` cannot write it and `getConversationMeta`
  leaves it out (one list of non‑metadata keys: `messages`, `id`,
  `alternatives`).
- **Ratings belong to their version** (they live on its messages); the memory
  fast loop reads them in kept versions too ([memory](../memory/memory.md)).

---

## System instructions (`src/lib/agent/instructions.ts`)

`composeInstructions(agentId)` concatenates, in order:

0. **The date/time line** (`currentDateTimeBlock()`) — **rounded to the hour, on
   purpose.** It sits at character 0 of the system prompt, which is position 0 of
   the whole prompt, and every prompt‑caching scheme matches a prefix from token
   0. At second resolution every run opened a prefix nothing had seen before and
   the cache hit rate was exactly zero. Do not restore finer resolution here;
   moving the block to the *end* of the system prompt is not an alternative
   either, because the system prompt is the first element of the array, so a
   divergence in its last line still invalidates every conversation message after
   it. If an agent needs the exact time, that wants a tool, not a prompt field.
1. **`CORE_POLICY`** (`src/lib/agent/config.ts`) — always‑on rules: delegation,
   Claude‑for‑dev, build‑vs‑modify, feature‑branch, memory guidance, doc‑updates,
   "VFS is not source", style.
2. **The agent's** personality (the `agentId` argument's `systemPrompt`). `agentId`
   is REQUIRED and comes from the conversation (per‑conversation agent) — there is
   no global "active agent"; a missing id throws (fail‑fast, no silent fallback).
3. **The memory snapshot** (`memorySnapshot()` — the frozen USER/MEMORY blocks; see
   [Memory](../memory/memory.md)).
4. **A skills index** (name + when‑to‑use; full bodies loaded on demand via
   `skill_load`, and bundled files via `skill_read_file`).

### The order of one model turn (060)

Every turn runs the same nine steps, in one order, enforced at runtime by a
sequencer the turn carries through all three layers that own pieces of it
(`src/lib/assistant/turn/pipeline.ts`). A step taken out of place is refused
where it happens.

| | Step | Who runs it |
|---|---|---|
| 1 | `transcript` | the loop |
| 2 | `cue-replay` — suppressed cue names filtered out | the loop |
| 3 | `injections-computed` | the loop |
| 4 | `compaction` | `model-turn.ts`, through the `compact` provider |
| 5 | `injections-inserted` | `model-turn.ts` |
| 6 | `provider-conversion` | the converter |
| 7 | `record-request` | the converter |
| 8 | `stream` | the converter |
| 9 | `record-response` | `callModel` |

The pairs that are *not* incidental:

- injections are **computed before** compaction so their size is reserved out
  of its budget, and **inserted after** it so compaction cannot summarise them
  away. One step for both makes either the budget wrong or the injection
  compactable.
- the record is of the body that was **actually sent**, so it sits between the
  conversion and the stream — not of `ModelCallRequest`, which is BOS's shape
  before any converter has run.
- cue replay is filtered **before** anything reads the transcript, or a
  suppressed cue reaches the model anyway.

A continuation (a reply cut at the output budget, spec 056) re-runs steps 6–9
with the same transcript, compaction and injections; it may not re-run 1–5.
A call that is not a conversation turn — a title, a summary, an item's
`sdk.llm.complete` — carries no sequencer: the order is a property of a turn,
not of every request BOS makes.

Delivery: the run's starter calls `composeInstructionBlocks(agentId)` once per
run and hands the loop the **named blocks** (060). The loop offers them to a
`composeSystemPrompt` provider, and joins them with `joinBlocks` — BOS's own
composition, byte-identical to what it has always been — when no set provides
one. Any `extendSystemPrompt` contributions are appended after that, and the
result is the system prompt for every model turn. Tool gating (016 allowlist + 025 deferred + Settings description
overrides) is applied per step inside the loop from the tool registry — the old
`withToolGate` model middleware is gone.

---

## Model calls (`src/lib/agent/model-call/`)

**Every text-generation request BOS sends goes through one function, `callModel`**
(spec 056; constitution II: every model call MUST stream). It is the only place
BOS builds a provider client to generate text — `tests/agent/one-model-path.test.ts`
fails on generation code anywhere else, and the unit suite's guard fails on any
model request that does not stream (`tests/_streamed-model-calls.cjs`).

| Caller | What it is |
|---|---|
| `streamModelTurn` (`src/lib/assistant/model-turn.ts`) | chat and sub-agent turns: compaction, then `callModel` |
| `complete()` (`src/lib/agent/llm.ts`) | titles, compaction summaries, skill improve, the provider test |
| `runToolLoop()` (`llm.ts`) | the memory loops, self-improve — one loop for every API |
| `invokeSubagent` (`src/lib/a2ui/service.ts`) | UI Preview generation (forced render tool) |
| `webSearch` / `webFetch` (`src/lib/agent/web-search.ts`) | provider-native search and fetch (`nativeTools`, a whole-call `deadlineMs`) |

Background calls are a prompt in, an answer out: no conversation, no compaction.

**One streaming adapter per provider API** — `anthropic.ts` (Anthropic Messages),
`chat-completions.ts` (OpenAI / codex / local servers), `responses.ts` (the
Responses API) — chosen by the provider: Anthropic family → Messages,
`openai-responses` → Responses, otherwise Chat Completions (a caller may move an
OpenAI-family provider to Responses, as native search does). They carry the
provider quirks once for every caller: `reasoning_content` deltas, `max_tokens` vs
`max_completion_tokens`, the jinja "no user message" guard, Anthropic prompt
caching on the system block. `transport.ts` holds the clients and the fetch both
SDKs use: a local server's HTTP 200 + JSON error body served as
`text/event-stream` becomes the server's own error, and a server that answers a
streaming request with one JSON body is recorded so the core can name it.

**Sampling and reasoning effort are two tables, not one** (060 FR-017, 065
FR-010). Both are DATA keyed by provider type, read by all three adapters, so
"what does this provider take, and under what name?" has one answer rather than
three that drift:

| | Sampling (`src/lib/agent/sampling.ts`) | Reasoning effort (`src/lib/agent/reasoning.ts`) |
|---|---|---|
| What it is | dials on how a token is picked | a model capability turned on, and how deep |
| Vocabulary | the provider's own ranges | fixed: `none`, `low`, `medium`, `high` |
| Table | `SAMPLING_CAPABILITY` — BOS's name → wire name | `REASONING_CAPABILITY` — provider type → wire SHAPE |
| Filter | `applySampling` | `applyReasoning` |
| Provider default | `ProviderConfig.sampling` | `ProviderConfig.reasoningEffort` |
| Per-call | `ModelCallRequest.sampling`, merged per parameter | `ModelCallRequest.reasoningEffort`, replacing |
| Precedence | `resolveSampling(config, request)` | `resolveReasoningEffort(config, request)` |

Separate because they have different shapes (Anthropic's reasoning control is a
nested `thinking` block plus `output_config.effort`, not a scalar), different
UI homes, and because **on Anthropic they are mutually exclusive**: a request
carrying extended thinking and `temperature`/`top_p`/`top_k` is refused. So
`applyReasoning` returns `excluded` — the sampling parameters this request may
not carry — and `applySampling` takes it, dropping them through the SAME
drop-and-report path (`ModelRequestRecord.dropped`) rather than a second one.
A parameter that did not reach the body is named exactly once, however it came
to be dropped.

`none` and "unset" both send **nothing at all**: a field saying "do not think"
is itself refused by several current models, so "off" means the body BOS has
always sent. BOS does not infer per-model support from model names — detection
is at runtime, and Settings → Test connection attributes a refusal to the
reasoning parameter by asking once with it and once without.

The control the user reaches it by is **one component mounted once**:
`ReasoningEffortControl` (`src/components/apps/assistant/`) is a brain icon
button in `ChatInputV2`'s controls row, beside the attach, mic and speaker
buttons. The row sits under the composer's full-width text box, so typed text
starts at the composer's left edge (`e2e/chat-composer-width.spec.ts`). That
composer IS the Assistant's, Build Studio's and every other
agentic window's, so FR-007 – FR-009 are structural rather than a checklist —
the control cannot be in one surface and not another. What the menu says (its
rows, which is ticked, what the closed button reports, whether the provider has
this at all) is framework-free in `ReasoningEffortMenu.ts` beside it, so the
unit suite can pin it: the suite runs with `--conditions=react-server`, where a
module importing `lucide-react` cannot be loaded at all — the same split, for
the same reason, as `ToolCardSummary.ts`.

For a chat run the per-call value is the **conversation's override**
(`src/lib/assistant/conversation-reasoning.ts`), read once in `startAssistantRun`
beside the voice and carried through `AgentLoopDeps` → `StreamTurn` →
`callModel`. Its ABSENCE means "follow whatever the default is now", so
clearing it deletes the key rather than writing today's default into the file.
Sub-agent delegations do **not** inherit it (Clarify): the user's intent is
about the main assistant's answers.

**How a reply ended is judged, per API, by its completion signal** (`message_stop`
with the `message_delta` stop reason; a non-null `finish_reason`;
`response.completed` / `response.incomplete`):

| Ended | Outcome |
|---|---|
| complete | the answer — unless it is **only reasoning**: "the model produced reasoning but no answer" (reasoning is never returned as the answer) |
| at the output budget, in its text | **continued** (below) |
| Anthropic `pause_turn` (a long server-tool turn) | resumed the same way, counting towards the same N |
| at the budget inside the reasoning, or inside a tool call's arguments | a named failure: it cannot be continued |
| without the completion signal, **after reply text** (a self‑hosted server that stalls, OOMs or times out its keep‑alive) | **continued** (below) — the same mechanism as a budget stop, counting towards the same N. With continuation off: "A reply was produced but the stream ended before the provider signalled completion…" |
| without the completion signal and **with nothing to prefill** — no text, or a last unit that was reasoning or a partial tool call (a dropped connection, a killed server, five silent minutes) | "The reply was cut off…", with its cause — partial text is never returned |
| the caller stopped it | the abort itself, checked FIRST (both SDKs end an aborted stream silently), never logged as a failure |
| a `deadlineMs` that fired | "no complete reply within S s" |
| the provider refused the request as too large (HTTP 413) | `request-too-large`, carrying the **measured** serialized request-body byte size |

Every named failure (`errors.ts`, the one place for the wording) names the provider
and is logged once (`agent.model-call`, warn).

**A 413 is named, and sized.** A provider (or the body-limited proxy in front of
it) that refuses an over-large request answers HTTP 413 with, typically, no body
at all — which the SDK raises as the bare string `413 status code (no body)`, a
failure with no name and no magnitude (self-heal case EHS-0037). The one place
the serialized body is still in hand is the transport seam, so `streamingFetch`
(`transport.ts`) flags `requestTooLarge` on the `TransportProbe` and measures the
body it just sent into `requestBytes`; `judgeUnfinished` reads the probe ahead of
the generic provider-error branch and raises the named `request-too-large`
failure, with the raw SDK string as its `cause` and the byte size in both the
message ("~N bytes") and the single warn log. A body whose size cannot be read is
reported as **size unknown** — never a fake zero. Every other status is routed
exactly as before (`tests/agent/model-call-request-too-large.test.ts`).

**Continuation.** A reply cut at the output budget in its text is continued by an
**assistant prefill** of the reply so far — a trailing assistant message the model
carries on from — up to the provider's `maxContinuations` (default 3; 0 for
OpenAI's own API, whose APIs have no prefill; see Providers below). A reply whose
stream simply **ended without a completion signal after producing text** is
continued by that same one mechanism (spec 066): a self‑hosted server that stalls,
OOMs or hits its keep‑alive timeout drops the stream instead of sending a
`finish_reason`, which is the dominant cut‑off mode on a local endpoint — exactly
where continuation is on by default. The decision is made in `callModel` from the
adapter‑agnostic `Attempt.end` / `Attempt.lastOutput`, so it is the same on all
three APIs, and a Stop, a deadline, a 413 or a non‑streamed answer each keep their
own verdict first (`isDroppedStream`, `errors.ts`). A dropped stream with **nothing
to prefill** — no text, or a last unit that was reasoning or a partial tool call —
stays the hard `cut-off` failure; with continuation off it is the distinct
`cut-off-continuation-off` ("a reply was produced…"), so the two are never
confused. Still unfinished after N continuations is the existing
`budget-exhausted`. The prefill is
trimmed (Anthropic rejects one ending in whitespace), and text deltas hold back a
trailing whitespace until more text follows, so what a viewer saw is exactly the
joined text the caller receives. On Anthropic the prefill carries the reply's
content blocks, server-tool blocks included. Each continuation is logged
(`reply continued`); in a chat it streams into the **same** message and is recorded
as a `reply_continued` run event (`{ messageId, continuation, of, budget? }`) — no
marker in the chat. `callModel({ continueFrom })` is the same mechanism for
"continue this reply from its text" on request (core spec 058 reuses it).

**A failed chat turn keeps what the user watched**: the streamed text (and
reasoning) is persisted as a normal assistant message, followed by the existing
error card — two messages, so older code sharing `data/` renders both. The error
card is the UI's: it is **not** in the model's view (`agent-loop.ts` filters
`error: true` messages), so a user who writes again instead of pressing Retry
does not hand the model the provider's error as its own earlier reply. Two turns
of one role in a row — assistant after assistant, or the user turns either side
of a dropped card — are joined into one (`"\n\n"`) before any API's conversion
(`normaliseTranscript`), because local chat templates refuse non-alternating
roles.

`complete({ system?, prompt, maxTokens?, correlationId? })` returns the answer
text; `runToolLoop({ system, prompt, tools, maxSteps?, onEvent?, hiddenIds?,
revealed?, correlationId? })` returns `{ text, steps, toolCalls }`
(`LlmTool` = `{ description?, parameters, execute }`, `MAX_STEPS = 8`). A tool call
whose arguments are not a JSON object is not executed; the model is told so
in-band. On hitting the step limit it returns a "review what was done, delegate a
focused follow-up" message. Both send the configured `maxTokens`, never a small
hardcoded cap. Embeddings are not generation: `embedTexts` (`src/lib/agent/embeddings/`,
065) keeps its own client.

---

## Providers (`src/lib/agent/provider.ts`, `provider-meta.ts`)

- Five provider types: `anthropic`, `openai`, `openai-codex`, `openai-compatible`,
  `openai-responses`, each with a **family** (`anthropic` | `openai`), default model,
  base‑URL placeholder, and `keyRequired`. The model call chooses the API from them
  (see [Model calls](#model-calls-srclibagentmodel-call)).
- `maxContinuations` (optional): how many times a reply cut at the output budget —
  or cut by a stream that ended without a completion signal — is
  continued. Unset → `resolveMaxContinuations` (`provider-meta.ts`, shared by the
  server and the Settings form's placeholder): **0 for OpenAI's own API** — the
  `openai-codex` / `openai-responses` types, an OpenAI-family provider with no base
  URL, or a host at `openai.com` or `*.openai.azure.com` — and **3 otherwise**. The
  type alone cannot decide it: a llama.cpp server configured as `openai` does
  continue. A value that is not a non-negative integer makes `getProviderConfig`
  throw naming the file and field; `PATCH /api/agent/provider` forwards it raw
  (integer ≥ 0 stores, `null` clears, anything else → 400).
- Config (incl. the API key) persists via `provider.ts` to `data/provider.json`
  and is **masked** in API responses — never echo a key to the client.
- `hasCredentials()` gates server features that need a model (review, improve,
  title generation).

---

## Context compaction (`src/lib/agent/compaction/`)

Long conversations are compacted **as a pure view transform** over the model input
array — the server‑owned transcript at `/Documents/Chats/<id>.json` is never
rewritten (spec 022 SC‑006). Wiring point is one call in
`src/lib/assistant/model-turn.ts`, before the transcript is converted to any
provider's shape:

```ts
const messages = await compactChatMessages(
  opts.conversationId, opts.system, opts.messages, c.maxTokens, c.maxInputTokens,
);
```

There is no catch around it: `compactChatMessages` contains and logs its own
failures, and anything that still escapes fails the turn — it never silently
sends the uncompacted transcript.

The effective budget is `(maxInputTokens ?? assumedContextTokens) − maxTokens`
— the **provider's** declared context window wins, and `assumedContextTokens`
is only the fallback for when AI Provider settings leave it blank. Context
injections and the serialized tools‑array cost are reserved out of this budget
before compaction runs, so the request it fits is the full request the
provider actually bills (023‑tools‑budget‑reservation — closing the EHS‑0030
tool‑heavy overflow). The compactor then applies **three layers** ordered by
increasing token pressure:

| Layer | Trigger (fraction of budget) | What it does | Cost |
|-------|------------------------------|--------------|------|
| 1. Placeholder clearing | `clearThreshold` (default 0.50) | Older tool_results (beyond the newest N pairs) get one‑line placeholders — content **and attachments** (see below). Kept deterministic → prompt‑cache hits still land. | 0 LLM calls |
| 2. Async summarization | `summarizeThreshold` (default 0.75) | Fire‑and‑forget: an out‑of‑band summarizer runs against the stored transcript, records the boundary + span hash + summary text in the sidecar. From the next turn on the view splices `<conversation_summary>…</conversation_summary>` in place of the summarized span. | 1 LLM call per boundary advance |
| 3. Mechanical fallback | `hardLimit` (default 0.92) | Synchronous three‑rung ladder in `truncate.ts`, stopping at the first rung that fits (see below). Layer 2 is still scheduled so the next turn benefits. | 0 LLM calls |

**How a request is measured — count, correct, verify (022 Amendment A).**
The estimator counts 4 characters per token; a JSON-dense transcript costs ~2.2
on the production model, so on tool-heavy turns the estimate ran ~45 % low.
Where the provider can count, `model-turn.ts` measures with the provider's own
**standard** endpoint (`model-call/count.ts`): `POST /v1/responses/input_tokens`
for every OpenAI-family provider, `POST /v1/messages/count_tokens` for Anthropic
(llama.cpp implements both) — the request converted exactly as the model call
converts it, images, tools and template included.

1. **Count** the whole request once (system, messages with the turn's
   injections, tools). A request whose estimate, even doubled, is under the
   clear threshold is not counted (`measure.ts`, FR-028).
2. **Correct**: the compactor is asked with `CompactionRequest.tokenRatio`
   (counted ÷ estimated); `compactChatMessages` divides its budget by it once,
   so every comparison — in estimate units, in the pure ladder — lands where
   the provider's tokens reach the limit.
3. **Verify**: the request about to be sent is counted again. Over the hard
   limit, it is compacted once more at the survivors' own (denser) ratio; still
   over the window, the turn fails with `request-over-window` and nothing is
   sent.

The policy (`compaction/measure.ts`): `tokenCounting` in `provider.json` —
**auto** (absent): count; a **404** means the endpoint does not count, recorded
in memory for that provider + base URL + model and logged once, and the
provider is measured by the estimator as before. **on**: a 404 fails like any
other failure. **off**: never ask. Any other counting failure fails the turn
with the named `count-failed` error — nothing estimates in its place. State is
in memory only (support per provider, the counts of the last few requests).
`compaction.measured` logs the ratio and the counts; `GET /api/compaction`
returns the conversation's last `measure`.

**The summarizer's requests fit the provider's window.** A block is
summarised in chunks sized by `backgroundPromptPlan` (`v2.ts`) — the same
input budget compaction works to, less the summarizer's prompt — shared with
the memory fast loop. A provider that counts has the block counted once and
its own ratio applied with no margin, and each built prompt counted before it
is sent (a chunk that does not fit is split in two); one that does not is
packed to half the budget. A message too large for one chunk is
cut in the middle in the summarizer's prompt (`cutMessage`,
`conversation-chunking.ts`). The chunk size used to be a private copy computed
from the *fallback* window (`assumedContextTokens`) alone, so with any model
under ~60K tokens every request overflowed and no block ever formed
(`tests/agent/compaction-summarizer-budget.test.ts`).

**Layer 3's ladder** (`applyHardLimitFallback`) goes least‑destructive first:

1. `truncateChatTail` — drop whole turns off the front.
2. `collapseOldToolGroups` — drop the **oldest** tool call/result groups from
   inside the surviving span. A group is one assistant tool‑call message plus
   every result answering it; collapsing removes the results and strips the
   `toolCalls`, leaving the assistant's text plus a `<tool_calls_elided:…>`
   marker. This is the only rung that reclaims tool‑call **arguments**, which
   Layer 1 never touches.
3. `forceClearAll` — placeholder every tool result, newest included.

Rung 2 exists because rung 1 can only cut at **turn** boundaries and an agentic
run has almost none — all its volume sits inside one turn. Without it, a
two‑turn/600k‑token run dropped nothing at rung 1 and went straight to rung 3,
which wipes the results the model asked for *this step* while leaving the
history that caused the overflow.

**The first‑turn pin is capped.** The opening turn is pinned as "original
intent", but pinning it without a ceiling deadlocks compaction outright once
that turn outgrows the window: nothing can reclaim it, and the model eventually
stops seeing even the tool results it just requested. `pinBudgetFraction`
(default 0.25 of the budget) bounds it. The first user message is always kept;
beyond the ceiling the rest of the turn becomes clearable like anything else.
Pinning is charged in whole **tool groups**, never per message — a pinned
assistant whose results were dropped is a half‑pinned group that no later layer
can act on. `unrecoverableTools` calls are deliberately **not** capped: naming a
tool there is an explicit "never lose this". What is kept is the **tool group**
that made the call, not its whole turn. An agentic run is one turn, so
protecting the turn let a single `skill_load` (the shipped default) keep every
sub‑agent result after it. One run held 350K tokens of scout results against a
317K budget, and every layer skipped them
(`tests/agent/compaction-unrecoverable-group.test.ts`).

**Images are priced by their pixels.** The estimator (`estimate.ts`) counts text
at 4 characters per token, but an image's base64 says nothing about what a
provider bills. `image-cost.ts` reads the width and height from the PNG, JPEG,
GIF or WebP header and prices the image at width·height / 750. That is
Anthropic's documented rate and the densest known. The local llama.cpp server
(Qwen3.8) was measured at one token per 32×32 px, capped at 4,096 per image.
Priced by bytes, one 1024×1024 PNG weighed ~870K tokens, and compaction cut real
history to make room for it. An attachment whose size cannot be read (a PDF, an
SVG) keeps the byte count, which overestimates its cost
(`tests/agent/compaction-image-cost.test.ts`).

**An attachment no adapter sends costs nothing.** `isSentToModel`
(`messages.ts`) is the one rule for which attachments reach a provider at all:
an image anywhere; a PDF only where the user attached it (Anthropic's document
block — no tool‑result form accepts one). Audio, video, an archive, a PDF in a
tool result are kept in the transcript for reference and never sent, so both
estimates charge only their reference. Priced at its base64 length, one 30 MB
video "cost" ~10M tokens and compaction threw history away for a file the model
never receives.

**Eliding a tool result elides its attachments.** `elideToolResult`
(`render.ts`), used by Layer 1 and by rung 3, replaces the content AND drops the
attachments, naming each one in an `<attachments_elided>` line (mime type and
VFS path) so the model can open it again. Replacing only the text kept every
image a tool ever returned in every request: c‑mwavevbmqiiq had 476 results
elided and all 132 of their images still sent, until the provider refused the
body (413). The transcript keeps every attachment — compaction is a view. A
block summary records them too: the summarizer is shown an `_attached_:` line
per message, since the summary replaces the messages, attachments and all
(`tests/agent/compaction-attachments.test.ts`).

**Bytes are measured separately from tokens.** A provider enforces two
independent limits, and pixel pricing — correctly — says nothing about the
second: a 1.5 MB PNG costs ~1K tokens but rides on the wire as ~2 MB of base64,
and a body-limited provider answers 413 before counting a token. `estimate.ts`
therefore also exposes `estimateRequestBytes(system, messages, tools)`: the
approximate serialized request size in **bytes**, mirroring the structure the
adapters serialize, with each attachment's base64 payload counted at its exact
on-the-wire length (a payload-less transcript reference, whose bytes the loader
restores before the send, costs a conservative proxy rather than nothing). It is
**advisory** — the proactive view a future pre-send byte cap compares against;
the reactive path is the exact measurement the transport takes when a 413
actually arrives. The token estimate and `image-cost.ts` are unchanged by it
(`tests/agent/compaction-request-bytes.test.ts`).

State lives in `data/memory/compaction/<convId>.json` (the "sidecar"): the
**blocks** (each a summary, its member message ids, and a SHA‑256 **digest** of
what it summarised — each member's role, text and tool traffic), the
projections from member id to block, and the block‑formation lock. Writes are
temp‑file + rename atomic.

**Edited history invalidates a summary (FR‑010).** A block whose members no
longer match its digest — a message edited in place by `mutateMessage` (059
FR‑025), or a cut through the middle of the block — is *stale*:
`withoutStaleBlocks` (`blocks.ts`) drops it before the view is rendered, before
new blocks are formed and before the self‑improvement transcript is built, so
its members are shown as they now are and are summarised again. The check is
where a summary is *used*, not in the editor, because block formation runs
fire‑and‑forget and writes back the whole sidecar it read — a deletion made on
edit could be undone by a formation already in flight. A block formed before
digests existed carries none and is used as it always was (`data/` is shared
across versions). The block redesign had lost this property; the earlier
sidecar kept it with a span hash.

**Constraint‑pinning invariant (FR‑017)**: the system prompt (`composeInstructions()`
output — CORE_POLICY + agent + memory + skills) is **never** compacted:
`compactChatMessages` receives it separately (`opts.system`) and only rewrites
the conversation messages. There is no model middleware in v2 — the turn feeds
the provider directly. Standing
constraints stated by the user inside the conversation are preserved by the
normative summarizer prompt (`prompts/compaction-summary-system.md`) which
requires a **Standing constraints** section be carried forward.

Config namespace `compaction` (`src/lib/config/registry.ts`) exposes every knob
to Settings and to the agent's config tools: `enabled`, `assumedContextTokens`,
`clearThreshold`, `summarizeThreshold`, `hardLimit`, `keepToolResults`,
`keepTailTurns`, `tailBudgetFraction`, `pinBudgetFraction`,
`unrecoverableTools`, `model`, `lockStalenessMs`, `blockSize`,
`maxRetainedBlocks`.

Compaction does **not** depend on 021 memory‑loops: the summarizer
(`summarize.ts`) imports no fast loop. The fast loop runs on its own — as the
scheduler job `system:memory.fast-loop` (seeded by `src/plugins/memory/`) and
on demand through `POST /api/assistant/reflect`.

For the design rationale, benchmarks, and the exhaustive edge‑case matrix, see
[Context compaction research](context-compaction-research.md) and spec
`bos-system-specs/022-context-compaction/`. For the memory loops themselves see
[Memory](../memory/memory.md).
