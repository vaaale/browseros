# Assistant API routes

Server endpoints behind the assistant subsystem. See the full table in
[API reference](../../api-reference.md).

---

## Chat runtime

| Route | Methods | Purpose |
|---|---|---|
| `/api/assistant/runs` | POST, GET | **The single send funnel.** POST `{ conversationId, agentId, message?, editOfMessageId?, attachments?, surfaceTools?, surfaceAgents?, mode?, generation?, instruction?, keepPartialOnStop? }` → `201 { runId, steered: false }`. **409** when the conversation already has an active run, when `editOfMessageId` is not the last user message, or when the conversation is archived. `mode: "steer"` (049) folds the message into the live run instead: `200 { runId, steered: true }`, where `runId` is the run already going — and falls back to starting a normal run when the conversation is idle. `mode` is orthogonal to `editOfMessageId`, which still auto‑cancels and restarts. GET `?conversationId=` → that conversation's active run or `{ runId: null }`; `?branch=` → every active run on a branch (the Supervisor's pre‑merge check, 053); `?all=1` → `{ activeRuns: [{ runId, conversationId, agentId, startedAt }] }` for the conversation list's running indicator (049) — **app‑owned runs are omitted** (059). |
| `/api/assistant/conversations/[id]` | PATCH | `{ title?: string, agentId?: string }` → rename the conversation and/or switch its agent via `patchConversationMeta` (the same queue as the loop's saves); messages are never touched. 400 for a bad body, an empty value, or any other field (`messages` included); 404 unknown conversation. |
| `/api/assistant/conversations/[id]/archive` | PATCH | `{ archived: boolean }` → set/clear the conversation's archived flag via `patchConversationMeta` (same per‑conversation write queue as the loop's transcript saves). 400 bad body, 404 unknown conversation. Archived conversations are read‑only: `POST /api/assistant/runs` returns **409** for them until unarchived (038). |
| `/api/assistant/conversations/[id]/messages` | GET, PATCH, DELETE | GET → `{ messages, alternatives }`: the viewer's transcript and its reply versions as an ids‑only index (`{ turns: { <user message id>: { order, inactive: { <reply id>: messageIds } } } }`), from **one** read (`loadConversationForViewer`). PATCH `{ messageId, feedback: { rating, at? } }` → stamp a rating. DELETE → remove the last turn and answer `{ messages, alternatives }` — the turn before becomes the last one, and its kept versions switchable again (064 C‑2). |
| `/api/assistant/conversations/[id]/alternatives` | GET, POST, DELETE | Reply versions (064). GET `?turnId&alternativeId` → `{ messages }`, an inactive version's text. POST `{ turnId, alternativeId }` → make it the **last** turn's reply; DELETE `{ turnId, alternativeId }` → delete one version (the active one only on the last turn: the next in order comes in, else the previous). Both answer `{ messages, alternatives }`. A switch starts no run and speaks nothing. |

**Errors (064 FR‑013).** Both conversation routes answer every store failure
through one mapping, `conversationErrorResponse`
(`src/lib/assistant/conversation-http.ts`): an unknown conversation, message,
turn or version **404** naming it; a run in progress **409** naming the run
(this process's, or another process's lease holder); not the last turn, a
turn's last version, or versions written by a newer BOS in a format this one
does not know **409**; a busy conversation lock (063) **503** naming the
holder — not a bare 500; another owner **403**.

**Regenerate keeps (064).** A content‑less `editOfMessageId` keeps the reply it
cuts as an inactive version of the turn (an error card is cut and discarded).
`run_started` carries `truncatedFromMessageId` — where the transcript was
**cut**: the old reply for a regenerate, the edited message for an edit, absent
when nothing was cut — and, whenever the run rewound the transcript,
`alternatives`, the post‑cut index, so every attached page has the new count
before the first delta. A regenerate of a turn whose versions a newer BOS wrote
in an unknown format is a **409** naming it; nothing is cut.

**Run events from hooks (067).** A run whose hook sets prepare it emits
`turn_preparing { set, text? }` — a set's `prepareTurn` started (no `text`) or
reported progress (≤ 1 per 250 ms per set, the last text always) — before the
first `step_started`. A run failed by a hook ends with `run_finished { reason:
"error", error, failure: { kind: "hook", set, hook, cause, timedOutAfterMs? } }`;
`error` keeps its sentence (*hook <point> of <set> failed: <cause>*, or *… timed out
after <n> ms*). A stopped run ends `cancelled` even when a hook was running.

---

### What a run produces (059)

`POST /api/assistant/runs` also accepts `generation`, `instruction` and `keepPartialOnStop`.

| Field | Meaning |
|---|---|
| `generation: "continue"` | Extend the **last assistant message** instead of answering a new one: no user message is appended, this turn's cue offsets are shifted by the text already there, and **no tools** are offered. **400** when the last message is not an assistant reply — a client gates the affordance, this is the backstop. |
| `generation: "draft"` | Stream a reply to the caller and **persist nothing**; `instruction` carries the one‑off question. No tools. May run alongside a live reply, and does **not** become the conversation's active run. |
| `keepPartialOnStop: true` | Keep a partial reply when the run is stopped mid‑turn. Off by default — discarding it is a recorded decision (2026‑07‑11). **400** together with `draft`, which persists nothing anyway. |
| `message` omitted, with `editOfMessageId` | A content‑less edit‑resubmit: the named user message is kept exactly (id, content, `createdAt`, attachments) and only what follows it is cut — and **kept**, as a version of the turn (064). This is what a *regenerate* is — BOS's own Regenerate button sends it (`regenerateReply`, `run-client.ts`), and so does the error card's Retry on a turn with kept versions (`retryAfterError`, 064 C‑7). |

Every edit‑resubmit, with or without a `message`, cuts the transcript through **the one cut**, `truncateAt`, after the run it replaces has been cancelled and has **settled** — and before the new run starts. So the cut is reported to whoever observes cuts (an item's `sdk.conversations.onTruncate`) like any other, and a run still settling cannot save the removed messages back. An edit of a conversation another process is running in is a **409** naming that process: it cannot be cancelled from here (063 ADR‑3).

`generation` is **not** `mode`: `mode` is delivery (049's `"steer"`), `generation` is what to produce. A request that sets both is a **400**.

**Who decides what.** The route checks only the *shape* of these fields, and refuses a wrong one **by name**: a `generation` other than `"continue"`/`"draft"`, a `keepPartialOnStop` that is not a boolean, an `instruction` that is not a string — each a **400** naming the field, never quietly read as the default. Whether a request may ask for what it asks — needs a message, may combine these options — is decided once, in `startAssistantRun`, which throws a `RunRequestError` carrying its status; the route maps that by class. An ordinary reply needs a `message` or `attachments`; an edit whose `message` is present but blank is a **400** (omit `message` to regenerate). Until this was fixed the route kept its own stricter "message required" rule and parsed none of `generation`, `instruction` or `keepPartialOnStop`, so none of this table was reachable over HTTP. `tests/assistant/run-options-over-http.test.ts` drives every row through the route.

## Provider

| Route | Methods | Purpose |
|---|---|---|
| `/api/agent/provider` | GET, PATCH | Read / update AI provider config. Key **masked** (GET returns `hasApiKey`, not the key). `maxContinuations` (056): a non-negative integer stores, `null` clears (the endpoint's default), anything else → 400. A damaged `provider.json` → GET 500 `{ error }` naming the file and field. |
| `/api/agent/provider/test` | POST | Test the provider connection. |

**Sampling (060).** `PATCH /api/agent/provider` takes `sampling` **whole**,
unlike the flat fields beside it: the declared `extended` parameters are a
SET, and a per-field merge would make a removed row un-removable. A run may
also carry `sampling` in its own POST body; the two merge **per parameter**,
run body first, with a `runOptions` hook's values between them.

Only what the provider accepts is sent, under that provider's own wire names
(`SAMPLING_CAPABILITY`, `src/lib/agent/sampling.ts`). Anything else is dropped
**by name** and reported on the turn record — never silently discarded. BOS
does not validate ranges: a value accepted by name and refused by range is the
provider's error, and inventing ranges BOS does not own goes stale without
anyone noticing.

For an `openai-compatible` endpoint the extra parameters are **declared**, not
guessed — BOS cannot know whether llama.cpp, vLLM or a stricter gateway is
behind a base URL, and some reject unknown fields outright.

---

## Agents & personality

| Route | Methods | Purpose |
|---|---|---|
| `/api/assistant/agent` | GET, PATCH, POST | GET (`?agentId`) → agents + that agent's **composed** instructions; PATCH (`agentId` required) → edit an agent's prompt/capabilities; POST → create an agent. No global "active agent". |
| `/api/assistant/title` | POST | Generate a short conversation title from the first exchange (isolated `complete()`, `maxTokens: 65535`, sanitized; never enters the chat). Returns 503 if no provider. |
| `/api/subagents` | GET, POST, DELETE | Sub‑agent registry. |
| `/api/subagents/delegate` | POST (NDJSON stream) | Run a sub‑agent, streaming `{type:"tool"}` events then `{type:"done"\|"error"}`. |
| `/api/subagents/[id]/abort` | POST | Abort in‑flight headless run `<runId>` and its family (ADR‑11 cascade) → `{aborted, runId}`. Idempotent. |

---

## Memory, skills, learning

| Route | Methods | Purpose |
|---|---|---|
| `/api/memory` | GET, POST, DELETE | GET → `{ user, memory }` entries; POST `{ target, action, content }`; DELETE `?target=&text=`. |
| `/api/skills` | GET (list / `?id=`), POST, DELETE | Skill CRUD (+ scripts/references; `previousId` to rename). |
| `/api/skills/improve` | POST | GEPA‑lite skill improvement from feedback. |
| `/api/skills/curator` | POST | Run the Curator (archive stale agent‑created skills). |
| `/api/assistant/reflect` | POST | The self‑improvement review pass over a transcript. |

See [Memory](../../memory/memory.md) and
[Self‑improvement](../../self-improvement/self-improvement.md).

---

## Notes

- All of these are server routes; clients reach them via `fetch` from action
  handlers or app components.
- The **provider key is never returned** — treat `data/provider.json` as a secret;
  GET responses expose only whether a key is set.
- `/api/subagents/delegate` and the workflow run route stream **NDJSON**; consumers
  read line‑delimited JSON, not a single body.
