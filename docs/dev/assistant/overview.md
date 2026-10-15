# Assistant subsystem: overview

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
2. **Start a run** — `POST /api/assistant/runs { conversationId, agentId, message,
   editOfMessageId?, surfaceTools?, attachments?, mode? }` →
   `src/lib/assistant/start-run.ts`. The
   **RunManager** (`run-manager.ts`, a `globalThis` singleton) owns one active run
   per conversation, an append‑only event log, and an `AbortController`. This
   route is also the authoritative read‑only gate for **archived** conversations
   (038): if the conversation's metadata has `archived: true` it returns **409**
   before any run starts — every send path (textarea, Enter, edit‑resubmit,
   voice) funnels through here, so the client's locked composer is UX only.
3. **The loop** (`agent-loop.ts`) composes instructions, then per step: streams a
   model turn (`model-turn.ts`, raw Anthropic/OpenAI SDK, compaction applied via
   `compaction/v2.ts`), gates tools (`gate.ts` + `tools.ts` `visibleTools`), and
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
5. **`src/app/api/llm/openai/[...path]/route.ts`** still normalizes OpenAI‑compatible
   calls (forces Chat Completions, surfaces `reasoning_content` as `<think>…</think>`).
6. **Steering a run already in flight** (049) — see
   [Mid‑run steering](#mid-run-steering-049) below. `mode: "steer"` on the same
   POST enqueues the message into the live run instead of returning 409.
7. **Run hooks** (`hooks.ts`) are the interception seam: `extendSystemPrompt` /
   `beforeToolCall` / `afterToolCall` / `onRunFinished`, registered globally or
   per‑run. Built‑ins: the active‑feature‑branch prompt note and background
   conversation titling (`title-hook.ts`).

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
  409, and `editOfMessageId` still auto‑cancels and restarts. `mode` is orthogonal
  to `editOfMessageId`.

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
- **Metadata writes are queue‑serialized**: `archived` persists via
  `PATCH /api/assistant/conversations/[id]/archive` →
  `patchConversationMeta` (`src/lib/assistant/conversation-store.ts`), which
  shares the per‑conversation `enqueuePerKey` critical section with the loop's
  transcript saves. Never write conversation metadata through a plain VFS
  write — that raced the loop and silently reverted `activeFeatureBranch`
  edits once (see `setConversationActiveFeatureBranch`'s doc comment).
- **Archived semantics**: hidden from default lists, shown in each surface's
  always‑visible *Archived* section, read‑only (409 from the runs route)
  until unarchived. Archiving never deletes anything and does not change
  which conversation is active; archiving the open conversation leaves it
  open with a locked composer.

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

Delivery: the run loop calls `composeInstructions(agentId)` once per run (plus any
`extendSystemPrompt` hooks) and passes the result as the system prompt to every
model turn. Tool gating (016 allowlist + 025 deferred + Settings description
overrides) is applied per step inside the loop from the tool registry — the old
`withToolGate` model middleware is gone.

---

## The LLM layer (`src/lib/agent/llm.ts`)

Provider‑agnostic helpers used by **local sub‑agents**, the **memory loops**, and
other server features. (The main chat uses `src/lib/assistant/model-turn.ts`
instead — a streaming, abortable per‑provider turn function — but shares the same
provider config.)

- `complete({ system?, prompt, maxTokens? })` — one non‑tool completion.
- `runToolLoop({ system, prompt, tools, maxSteps?, onEvent? })` — a bounded
  tool‑use loop. `LlmTool` = `{ description?, parameters (JSON Schema), execute }`.
  Default `MAX_STEPS = 8`.

It branches on `familyOf(provider)`:

- **anthropic** → Anthropic Messages API, system prompt with `cache_control:
  ephemeral` (prefix caching).
- **openai** → Chat Completions. `messageText()` falls back to
  `reasoning_content` so "thinking" models still yield text.

Both paths use the configured `maxTokens` (never a small hardcoded cap — reasoning
models need room). On hitting the step limit they return a "review what was done,
delegate a focused follow‑up" message rather than silently stopping.

---

## Providers (`src/lib/agent/provider.ts`, `provider-meta.ts`)

- Four provider types: `anthropic`, `openai`, `openai-codex`, `openai-compatible`,
  each with a **family** (`anthropic` | `openai`), default model, base‑URL
  placeholder, and `keyRequired`. `familyOf(provider)` drives the SDK choice.
- Config (incl. the API key) persists via `provider.ts` to `data/provider.json`
  and is **masked** in API responses — never echo a key to the client.
- `hasCredentials()` gates server features that need a model (review, improve,
  title generation).

---

## Context compaction (`src/lib/agent/compaction/`)

Long conversations are compacted **as a pure view transform** over the model input
array — the client‑owned transcript at `/Documents/Chats/<id>.json` is never
rewritten (spec 022 SC‑006). Wiring point is one call in
`src/lib/assistant/model-turn.ts`, before the transcript is converted to any
provider's shape:

```ts
const messages = await compactChatMessages(
  opts.conversationId, opts.system, opts.messages, c.maxTokens, c.maxInputTokens,
).catch(() => opts.messages);
```

The effective budget is `(maxInputTokens ?? assumedContextTokens) − maxTokens`
— the **provider's** declared context window wins, and `assumedContextTokens`
is only the fallback for when AI Provider settings leave it blank. The
compactor then applies **three layers** ordered by increasing token pressure:

| Layer | Trigger (fraction of budget) | What it does | Cost |
|-------|------------------------------|--------------|------|
| 1. Placeholder clearing | `clearThreshold` (default 0.50) | Older tool_results (beyond the newest N pairs) get one‑line placeholders. Kept deterministic → prompt‑cache hits still land. | 0 LLM calls |
| 2. Async summarization | `summarizeThreshold` (default 0.75) | Fire‑and‑forget: an out‑of‑band summarizer runs against the client transcript, records the boundary + span hash + summary text in the sidecar. From the next turn on the view splices `<conversation_summary>…</conversation_summary>` in place of the summarized span. | 1 LLM call per boundary advance |
| 3. Mechanical fallback | `hardLimit` (default 0.92) | Synchronous three‑rung ladder in `truncate.ts`, stopping at the first rung that fits (see below). Layer 2 is still scheduled so the next turn benefits. | 0 LLM calls |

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
can act on. `unrecoverableTools` turns are deliberately **not** capped: naming a
tool there is an explicit "never lose this".

State lives in `data/memory/compaction/<convId>.json` (the "sidecar"): the
boundary count, a SHA‑256 span hash (so client‑edited history invalidates the
summary — FR‑010), the summary text, the clearWatermark, and a summarization
lock. Writes are temp‑file + rename atomic.

**Constraint‑pinning invariant (FR‑017)**: the system prompt (`composeInstructions()`
output — CORE_POLICY + agent + memory + skills) is **never** compacted. The
middleware only rewrites the non‑system portion of `params.prompt`. Standing
constraints stated by the user inside the conversation are preserved by the
normative summarizer prompt (`prompts/compaction-summary-system.md`) which
requires a **Standing constraints** section be carried forward.

Config namespace `compaction` (`src/lib/config/registry.ts`) exposes every knob
to Settings and to the agent's config tools: `enabled`, `assumedContextTokens`,
`clearThreshold`, `summarizeThreshold`, `hardLimit`, `keepToolResults`,
`keepTailTurns`, `tailBudgetFraction`, `pinBudgetFraction`,
`unrecoverableTools`, `model`, `lockStalenessMs`, `blockSize`,
`maxRetainedBlocks`.

021 memory‑loops is a **soft dependency**: before writing a summary the
compactor `await import('@/lib/agent/memory/fast-loop')` and, if `runFastLoop`
exists, runs it first so durable lessons hit the memory store before the raw
span is compacted away. Absence is a logged skip (US‑4.3), never a failure.

For the design rationale, benchmarks, and the exhaustive edge‑case matrix, see
[Context compaction research](context-compaction-research.md) and spec
`bos-system-specs/022-context-compaction/`. For the write‑before‑compaction
pattern with 021 see [Memory](../memory/memory.md).
