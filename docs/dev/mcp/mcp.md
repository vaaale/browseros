# MCP integration

BOS connects to **MCP (Model Context Protocol)** servers and exposes their tools to
the assistant through a **gateway** (progressive disclosure) — it does NOT dump every
server's tools into the request. Modules: `src/lib/mcp/`. See `specs/014-mcp-tool-gateway/`.

---

## Types & transports (`src/lib/mcp/types.ts`)

`McpServerConfig` is keyed by **`name`** (unique). Fields:
`{ name, description?, transport?, endpoint?, apiKey?, headers?, command?, args?, env?, cwd?, includeInDevHarness? }`.
`description` is the index shown to the agent (see Gateway). `includeInDevHarness`
(default `false`) opts the server into the Dev Harness's own generated config —
see [Sub-agents & delegation § How the dev agent runs](../assistant/sub-agents-and-delegation.md)
and `specs/029-settings-dev-harness/`; this module owns only the flag/field, not
what happens when it's read.
`McpToolDescriptor` (`{ server, name, description?, schema? }`) is one tool as
surfaced by discovery.
Three transports:

- **`http`** — streamable‑HTTP. `endpoint` (URL); optional `apiKey` (sent as
  `Authorization: Bearer …`) and `headers` (arbitrary custom headers, e.g.
  `Private-Token`; custom headers win over the bearer one).
- **`sse`** — server‑sent events. Same fields as `http`.
- **`stdio`** — a local spawned process: `command` + `args` + `env` + `cwd`
  (e.g. `command: "docker"`, `args: ["run","-i","--rm", …]`). Older configs that
  packed a command line into `endpoint` still work (parsed as a fallback). The
  process gets the SDK's default environment plus `env`. None of the server's
  own environment is inherited.

---

## Store (`src/lib/mcp/store.ts`, server‑only)

Persists the server list at `data/mcp-servers.json`
(`listMcpServers`/`addMcpServer`/`removeMcpServer`), **keyed by `name`** (add is an
upsert by name; remove takes a name). Seeded from `BOS_MCP_SERVERS`
(comma‑separated endpoints) on first use.

Every write is queued on the file (`enqueuePerKey`): two read‑modify‑writes at
once used to read the same list, and the second save dropped the first's server
(062 A‑11). Inside the queue, after the write, the store tells the session pool
(`serverSettingsWritten`, below): a stdio server whose process‑making settings
changed — or that was removed — is retired, and discovery forgets its tools.

---

## Client (`src/lib/mcp/client.ts`)

Wraps `@modelcontextprotocol/sdk`: `connectMcpClient` (right transport, with custom
headers / stdio command+args), `extractContent` (text + MCP‑UI passthrough +
images), and `probeMcpServer` (used by the MCP panel status and the Settings
**Test** button). A `stdio` server is started by `BosStdioClientTransport`
(`src/lib/mcp/stdio-transport.ts`), **not** the SDK's `StdioClientTransport`.
It is the SDK's transport on `start()` from `@/lib/process`, so the server runs
under BOS's process helper instead of being forked from the multi-GB server
(spec 058). It keeps the SDK's framing and its close sequence: stdin EOF, then
SIGTERM after 2 s, then SIGKILL after 2 s more. Unlike the SDK, `send()` settles
on the write itself, so a request whose stream is destroyed (the helper died)
rejects instead of hanging. Lint refuses the SDK's stdio transport anywhere
else in `src/`. The transport records how the process ended (`exit` —
`{ code, signal }`) *before* it reports the close, so the gateway can say a call
died because its server exited. Designed to **degrade gracefully** — an
unreachable server yields an error for that server rather than failing the chat.

A connect is bounded (8 s; 30 s for stdio, which may have to boot). A connect
that times out **closes what it started** and clears its timer — it used to leave
the stdio child running until BOS exited (062 A‑4). And a client closed right
after a stop still **delivers the stop**: the SDK sends `notifications/cancelled`
without awaiting it, and a close that landed first aborted that send, so the
server never learned the call was stopped. `close()` waits for every
notification already being sent (requests are not waited for).

## Sessions (`src/lib/mcp/sessions.ts`, 062)

How the gateway reaches a server: `openSession(cfg)` → `{ client, pooled,
tools(), exit(), release() }`.

- **A stdio server keeps one live process**, per server configuration, per BOS
  process, shared by every caller (an agent's `mcp_tool_call`, an item's
  `sdk.mcp`, an MCP app's proxy call). Its first call starts it; its tool list
  is read **once per session** (cleared by `notifications/tools/list_changed`);
  concurrent calls share the client, multiplexed by JSON‑RPC id. Before this,
  every call started the process anew — one role‑play image was five `uvx
  comfy-mcp` start‑ups and five `tools/list`.
- **Pool on `globalThis`** (`__bosMcpStdioSessions`), keyed by the server's
  `name` with a **fingerprint** (sha‑256 of `command`, `args`, resolved `cwd`,
  `env`, `endpoint`). Instrumentation and each route handler are separate module
  graphs; a module‑level map would start one server per graph. Editing a
  server's description restarts nothing.
- **Single flight**: two first calls start one process; a failed connect fails
  every waiter and leaves no entry.
- **It ends** when idle for `MCP_STDIO_IDLE_MS` (5 min, after its last call),
  when its settings are written (the store's hook) or found changed at the next
  open (the fingerprint — a write by another process or by hand), and when its
  process dies. *Retired* means no new call uses it; a call already running
  finishes against the server it started on, and the process ends after it. A
  removed server's next call is refused by the allow‑list (`no-such-server`),
  never by a dead session.
- **A crash** drops the session at once; the calls in flight fail
  `server-exited` with the exit code (its stderr is in BOS's log), and the next
  call starts it again.
- **HTTP/SSE stay per call** — connect, list, call, close — as before: a
  streamable‑HTTP session is the server's own state with its own expiry.
  `probeMcpServer` (Settings → **Test**) is never pooled: it tests a config,
  maybe unsaved, and must start it fresh.

A stdio server now keeps whatever state it holds between calls (a working
directory, a login) for the life of its session.

Discovery's short memory lives here too: `recentTools(cfg)` / `rememberTools`
— a 60 s cache of each server's tool list for `find`/`list`, keyed by name and
fingerprint, dropped when the server's settings are written. **Calls never use
it**: a call reads the tool list through its session.

### Images come out of the result, not through it

`extractContent(result)` returns `{ text, attachments }`, splitting what the model
**reads** from what it **sees**. MCP spells an image flat
(`{type:"image", data, mimeType}`); the Messages API nests its source
(`{type:"image", source:{type:"base64", …}}`). Rewrapping is the **host's** job,
and BOS's `Attachment` (`src/lib/assistant/messages.ts`) is the intermediate
shape — `model-turn.ts` renders it per provider.

Skipping that conversion is not a no‑op. The old `extractText` kept only `text`
items, so an image‑only result produced nothing and fell through to
`JSON.stringify(result)`: **the whole base64 payload entered the model's context
as a string** — unreadable to the model, and 15–25k tokens per screenshot. `text`
never carries image bytes now, so a caller that drops `attachments` loses the
image entirely rather than silently inlining it.

`extractText` remains as a text‑only wrapper for callers that cannot carry an
attachment (the CopilotKit client, the Claude Code harness probe); an image‑only
result reads to them as a short description.

---

## Gateway (`src/lib/mcp/gateway.ts`)

How the agent actually uses MCP tools (014). Instead of injecting tools, the agent
gets a tiny fixed tool set and the per‑server **descriptions** in its instructions
(`composeInstructions` injects an index of the agent's *allowed* servers). Every
entry point takes an **`McpCaller`** — `{ agentId, caller, runId? }` — whose agent's
allow‑list (`011`) decides which servers it reaches, and whose `caller`
(`"assistant"`, `"api"`, `"mcp-app"`, `item:<id>`) is logged:

- `findTools(query, who)` — search tool name+description across allowed servers
  (v1 matcher = wildcard/substring via `makeToolMatcher`, isolated so semantic
  search can replace it; returns `McpToolDescriptor[]` with schemas).
- `listServerTools(server, who)` — one server's tools, with schemas.
- `callServerToolRaw(server, tool, args, opts)` — **the one call policy** (below).
- `callServerTool(server, tool, args, opts)` — the policy plus the agent‑facing
  encoding (`extractContent`: MCP‑UI passthrough, images lifted out). Returns
  `{ result, attachments? }` or `{ error, failure }`; `mcp_tool_call` persists the
  attachments and hands the loop a `ToolExecuteResult`.
- `readServerResource(server, uri, who)` — an MCP app's `ui://` document.

### The one call policy — `callServerToolRaw` (062 ADR‑1)

`opts` is `McpCallOptions` = `McpCaller` + `{ signal?, onProgress?, timeoutMs? }`.
In order: resolve the server for the caller, open its session, read its tools,
validate the arguments against the tool's schema (`validate.ts`, cached by tool
**and schema content** — a server whose schema changed is validated against the
new one, 062 A‑5), apply the adapter, call, log, release.

- **Resolution and its three refusals.** The agent is a persisted one, or — for a
  headless run — the in‑memory agent registered under that id for `runId`. An id
  no agent has is refused **`unknown-agent`** (062 A‑2). An agent's MCP list
  permits exactly the servers it names — none when it names none, for every
  kind of agent (072). Then **`no-such-server`** (*no MCP server named "x" is
  configured (Settings → MCP Servers)*) and **`not-allowed`** (*MCP server "x" is
  not allowed for agent Writer ("writer") — allow it in Settings → Agents → Writer →
  MCP*): the path names the agent as that page lists it, by its display name, and the
  id follows to tell two of a name apart. The old single sentence named neither the
  agent nor the fix.
- **What an empty list means** is one rule, `mcpListPermits`
  (`src/lib/agent/agent-permissions.ts`, 068 C-5): a non-empty list permits only
  the servers it names (by name or endpoint); an empty or absent one is **every
  server** for BOS's own agents and **no server** for an installed item's agent
  (the agent store stamps its `itemId`). The prompt's MCP index block reads the
  same rule, so it names exactly what the agent can reach. An item agent's list
  is its effective one — the item's defaults with what the user allowed in
  Settings → Agents ([item plugins §11](../plugins/item-plugins.md#11-the-agents-an-item-brings)).
- **A stop is not a failure.** When `opts.signal` aborts, the call **rejects with
  the signal's own reason** — after the SDK has sent `notifications/cancelled`
  (the SDK's own rejection, `McpError(RequestTimeout)`, is replaced).
- **Progress** goes to `opts.onProgress`, and resets the request's timer.
- **The limit**: `timeoutMs` per request, reset on progress; default
  `MCP_CALL_TIMEOUT_MS` = 280 s (`mcpRequestOptions`).
- **A tool that ran and failed is a result** (`isError: true`), never a failure.
  Only "the call did not happen / did not finish" is: the answer is then
  `{ error, failure }`, `failure` one of `unknown-agent`, `no-such-server`,
  `not-allowed`, `connect`, `unknown-tool`, `invalid-arguments`, `timeout`
  (`timeoutMs`), `server-exited` (`code`, `signal`), `call` (`cause`). `error` is
  `describeMcpFailure(failure)` — the one wording.
- **One log line per call**, component `mcp.gateway`: `server`, `tool`,
  `agentId`, `caller`, `transport`, `session` (`pooled` | `per-call`),
  `durationMs`, `outcome` (`ok` | `tool-error` | `failed` | `refused` |
  `aborted`), `failure`. `info` for ok/tool‑error/aborted, `warn` otherwise.
  Arguments and results never enter it.

The Assistant's `mcp_tool_call` passes the run's `signal` and turns progress into
`ctx.onEvent({ type: "mcp_progress", mcp: { server, tool }, progress, total? })`
— a `tool_progress` event that also re‑arms the run's idle tool timeout, so a
long call that reports progress is not cut off. (No top‑level `tool` key: the
chat card would draw it as a nested child card. The card does not draw MCP
progress.) The routes pass no signal.

### `mcp_tool_call.args` is a hand‑escaped JSON **string**

`mcp_tool_call` declares `args` as a JSON object **string**, not an object parameter:
an `object`‑typed parameter with no declared sub‑properties gets closed down to `{}` by
some providers, stripping the model's keys. A string passes through untouched and
`parseToolArgs` (`src/lib/mcp/args.ts`) parses it into the object handed to
`callServerTool`.

The cost of that design is that the model must hand‑escape the whole argument object
into one string, which is fragile for **large or quote‑heavy payloads** — `JSON.parse`
throws and the tool returns `args is not valid JSON: …` *before* any MCP round‑trip, so
the gateway's schema validation never runs and the server is never contacted. The remedy
is to **split the argument set across several smaller `mcp_tool_call` invocations** (or
shorten one long value) and re‑call. Both the `args` parameter description and the
invalid‑JSON error say so, so the model gets the guidance up front and again in‑band
(`050-mcp-args-fragility`). There is deliberately **no size cap** — a large but valid
payload must still parse.

The agent‑facing read tool **`mcp_server_list`**
(`src/lib/assistant/tools/server/mcp.ts`) enforces the allowlist too: it resolves its
list through the same gate — `allowedServers(who)` — rather than the raw global
registry (`listMcpServers()`), so the servers it advertises are exactly the ones the
rest of the gateway will accept for that agent (`048`). A missing `agentId` surfaces
the gateway's in‑band `Error: … (no active-agent fallback)` instead of falling back
to the full registry.

**No tool result carries a server's credentials.** `mcp_server_list`, and the server
lists `mcp_server_add` and `mcp_server_remove` answer with, are summaries —
`{ name, description?, transport }`, from the gateway's `serverSummary` — never the
config: its `endpoint`, `apiKey`, `headers`, `command`, `args` and `env` stay in
Settings. A tool result is the model's context and is saved in the chat transcript, and
the full config once put every bearer token and header secret into both. An item's
`sdk.mcp.servers()` answers the same summary, from the same function
(`tests/assistant/mcp-tools-no-credentials.test.ts`).

Exposed at **`/api/mcp/tools`** (GET `?server=` / `?find=` with a required
`agent` — 400 without it; POST `{server, tool, arguments, agent}`) and to the
agent as the server tools `mcp_server_list`, `mcp_tool_search`,
`mcp_server_tools`, `mcp_tool_schema` and `mcp_tool_call`
(`src/lib/assistant/tools/server/mcp.ts`), which pass the run's agent.

An item calls MCP through the same policy, as one of its own agents —
`sdk.mcp` ([item plugins §17](../plugins/item-plugins.md)).

## Interactive UI: MCP‑UI and MCP Apps (`src/lib/mcp/ui.ts`)

Two conventions exist for a tool that wants to show a UI, and BOS supports both.
The MCP gateway builds a structured `mcpUi` field from the tool's declaration
or embedded resource. The assistant streams and saves it on the tool message
alongside the model-facing result text. `components/agent/v2/McpAppFrame.tsx` renders it
in a **sandboxed iframe** (no `allow-same-origin` — a third‑party document stays in
an opaque origin).

| | **MCP‑UI** | **MCP Apps** (SEP‑1865) |
|---|---|---|
| Where the HTML is | **embedded** in the tool result, as a `resource` content item | a **separate** `ui://…` resource |
| What the tool declares | nothing | `_meta.ui.resourceUri` on the tool definition |
| How BOS gets it | `extractContent()` in `client.ts` | `resources/read`, on render, via `GET /api/mcp/ui` |
| Payload field | `html` / `url` | `resource: { server, uri }` |

For declared MCP Apps, `mcpUi` carries the resource reference and the data for
the app. `McpAppFrame` fetches the document when the message renders. The model
receives result text through the normal tool message path. The renderer treats
all result text, including legacy `MCP-UI…` strings, as text even if it resembles
app metadata.

Both spellings of the declaration are read — `_meta.ui.resourceUri` and the
deprecated `_meta["ui/resourceUri"]` — because `registerAppTool` in
`@modelcontextprotocol/ext-apps` writes both (`declaredUiResource`).

### An app renders INLINE IN THE MESSAGE, like an image

`McpAppFrame` is mounted by **`MessageListV2`**, in the assistant message body,
between the answer text and the tool-call chain — the same surface an image
attachment renders on. An app is the turn's **answer**, not a detail of the tool
call that fetched it. `mcpAppsFor(cards)` collects a turn's apps in call order.

An image an MCP tool returned renders on that surface too, for the same reasons
and by the same shape: `toolImagesFor(cards)`, right below the apps. See
[actions & tools → Returning an image from a tool](../assistant/actions-and-tools.md#returning-an-image-from-a-tool).

It is emphatically **not** in the tool card, and the first attempt at this was
wrong twice over. Inside the card's Output section the frame was never *mounted*
at all: every collapse flag defaults to closed
(`DEFAULTS = { header: false, input: false, output: false }`) and `Section`
renders `{open && children}`, so the app's effects never ran and its `ui://`
resource was never fetched — a symptom indistinguishable from a broken server
(correct tool result on the wire, no `resources/read` in the server's console).
Moving it to card level fixed the mounting but still read as a footnote to a
collapsed trace.

The card keeps the **trace**: its Output section shows the tool's summary text
(`outputBodyMode` → `"app-summary"`) and never a frame. Two frames would be two
live App instances posting two `ui/initialize` handshakes with independent
JSON-RPC id counters at the same window.

### The host handshake (`src/lib/mcp/app-host.ts`)

Framing the document is **not** sufficient. An MCP app opens a JSON‑RPC channel to
`window.parent` on mount, sends a `ui/initialize` **request**, and renders nothing
until it is answered — so a host that only frames HTML leaves every compliant app
on its "connecting" placeholder forever.

`handleAppMessage()` is the pure, DOM‑free reducer for that protocol:
`ui/initialize` → the four required keys (`protocolVersion`, `hostInfo`,
`hostCapabilities`, `hostContext`; the app's schema requires all four and throws
without them), `ui/notifications/initialized` → deliver the tool result,
`ui/notifications/size-changed` → resize, unknown **request** → a `-32601` error
(an unanswered request hangs the app), unknown **notification** → ignored.
`McpAppFrame` is only the transport around it.

**The frame takes the height the app asks for.** An app measures its own content
and reports it with `ui/notifications/size-changed`, driven by a `ResizeObserver`
inside `App.setupSizeChangedNotifications`, so it re‑reports whenever the content
changes — filtering a list, expanding a row — and the frame tracks it live
(measured against the reference dashboard: 1762px with all rows, 1522px filtered
to one category, content and frame equal in both). `frameHeight()` applies only
two guards, and neither is a layout opinion: a floor, because apps report `0`
transiently while laying out, and a ceiling, because the document is third‑party
and a reported 10 000 000px would make the conversation unscrollable. Past the
ceiling the app scrolls internally, exactly as an oversized image degrades.

**And the app is told how much room it has.** The converse direction: an app lays
itself out against `hostContext.containerDimensions`, so BOS measures the frame
and sends it — at `ui/initialize`, and again as
`ui/notifications/host-context-changed` whenever the frame's width changes.
`containerDimensionsFor()` sends a concrete **width** and a **maxHeight**, never a
fixed `height`: the app picks its own height and reports it back, so pinning one
would ask it to lay out to a box that is about to change. (The ext-apps schema
requires exactly this shape — either `width` or `maxWidth`, either `height` or
`maxHeight`; it is an intersection of two unions, and getting it wrong makes
`connect()` throw and the app render "Connection Error".)

Updates are gated on `ui/notifications/initialized` — `HostReaction.ready`. An
app's notification handlers are attached during `connect()`, so anything pushed
before that is dropped on the floor. They are also deduplicated on width, so a
`ResizeObserver` firing continuously during a drag sends one notification per
actual change.

### An app can call its own server's tools

`serverTools` **is** advertised, and served. An app cannot make the call itself:
its frame is sandboxed without `allow-same-origin`, so its origin is opaque and
`fetch("/api/…")` from inside it is blocked (see design‑heuristics, *"Opaque‑origin
sandboxed apps can't fetch BOS APIs directly"*). It posts a `tools/call` REQUEST
to the host; `handleAppMessage` returns it as `HostReaction.call` — the reducer is
pure and cannot do I/O — and `McpAppFrame` performs it against
**`POST /api/mcp/ui/call`**, answering with `toolCallResponse`/`toolCallError`.

Two boundaries, both deliberate:

- **The server is host‑supplied.** It comes from the app metadata BOS built when the
  tool ran, never from the app, so a third‑party document cannot name a different
  server than the one it came from. The app sends only a tool name and arguments.
- **The agent's allowlist still applies.** The route delegates to
  `callServerToolRaw()` — the same function `mcp_tool_call` uses. It is not a
  softer door into the gateway; it is the same door.

`callServerToolRaw()` is where the call policy lives (above); `callServerTool()` is
a thin wrapper that extracts text, attachments and app metadata. One gate, every
caller — a duplicated gate is how one copy eventually drifts into a weaker one.

The result crosses back **raw**. An app is an MCP client: it reads
`structuredContent` and `isError` off the real object, so the agent path's
flattening would break it. A failure to make the call at all comes back as a
JSON‑RPC **error**, not `{result: {isError: true}}` — the app distinguishes "the
tool ran and failed" from "the call never happened", and only the error form
rejects its promise.

BOS advertises `extensions["io.modelcontextprotocol/ui"]` in `initialize`
(`client.ts`) so a server can gate on it — `getUiCapability()` exists precisely so
a server can register an app‑enhanced tool for capable hosts and a text‑only one
otherwise.

---

## HTTP (`/api/mcp`)

- **GET** → `{ servers }`; **GET `?probe=<name>`** → `{ result: { ok, tools?, error? } }`
  (probes a saved server by name).
- **POST** body = a full `McpServerConfig` → upsert (validated per transport).
  With `{ test: true, … }` it **probes the given config without saving** — this is
  what the Settings "Test connection" button uses.
- **DELETE `?name=<name>`** removes (also accepts `?endpoint=` for back‑compat).

**GET `/api/mcp/ui?server=<name>&uri=<ui://…>&agent=<id>`** (all three required)
→ `{ html, mimeType }` resolves an MCP app's declared resource. A thin delegate over
`readServerResource()`, so the agent's server allowlist is enforced on it exactly
as on every other gateway entry point.

Config UI: **Settings → MCP Servers** (`src/components/apps/settings/McpServersTab.tsx`,
registered as the `mcp` namespace) — CRUD for all three transports, a **Description**
field, custom headers/env editors, a **Test** button, and JSON import. The agent's
server tools (`src/lib/assistant/tools/server/mcp.ts`): management —
`mcp_server_add` / `mcp_server_remove`; usage (the gateway) — `mcp_server_list`,
`mcp_tool_search`, `mcp_server_tools`, `mcp_tool_schema`, `mcp_tool_call`. The MCP
panel (`InfoPanel.tsx`) lists servers and probes each for live status.
