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
  packed a command line into `endpoint` still work (parsed as a fallback).

---

## Store (`src/lib/mcp/store.ts`, server‑only)

Persists the server list at `data/mcp-servers.json`
(`listMcpServers`/`addMcpServer`/`removeMcpServer`), **keyed by `name`** (add is an
upsert by name; remove takes a name). Seeded from `BOS_MCP_SERVERS`
(comma‑separated endpoints) on first use.

---

## Client (`src/lib/mcp/client.ts`)

Wraps `@modelcontextprotocol/sdk`: `connectMcpClient` (right transport, with custom
headers / stdio command+args), `extractContent` (text + MCP‑UI passthrough +
images), and `probeMcpServer` (used by the MCP panel status and the Settings
**Test** button). Designed to **degrade gracefully** — an unreachable server yields
an error for that server rather than failing the chat.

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
(`composeInstructions` injects an index of the agent's *allowed* servers). The
gateway provides three operations, all enforcing the agent's allowlist (`011`):

- `findTools(query, agentId?)` — search tool name+description across allowed servers
  (v1 matcher = wildcard/substring via `makeToolMatcher`, isolated so semantic
  search can replace it; returns `McpToolDescriptor[]` with schemas).
- `listServerTools(server, agentId?)` — one server's tools, with schemas.
- `callServerTool(server, tool, args, agentId?)` — execute, reusing
  `connectMcpClient` + `extractContent` (MCP‑UI passthrough, images lifted out).
  Returns `{ result, attachments? }`; `mcp_tool_call` persists the attachments and
  hands the loop a `ToolExecuteResult`. Per‑server tool lists are cached briefly
  (TTL) so repeated find/list/call don't reconnect each time.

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
list through the same gate — `allowedServers(agentId)` — rather than the raw global
registry (`listMcpServers()`), so the servers it advertises are exactly the ones the
rest of the gateway will accept for that agent (`048`). A missing `agentId` surfaces
the gateway's in‑band `Error: … (no active-agent fallback)` instead of falling back
to the full registry.

Exposed at **`/api/mcp/tools`** (GET `?server=` / `?find=`; POST `{server,tool,args}`)
and to the agent as `findTools` / `listMcpServerTools` / `callMcpServerTool`
(`McpActions.tsx`, which threads the chat's `agentId` for scoping).

## Runtime wiring (`src/lib/agent/runtime.ts`)

`buildRuntimeOptions()` does **not** inject user‑configured MCP servers (the gateway
handles those). It injects **only** the managed browser‑automation server (when
enabled — see [Browser automation](../automation/browser-automation.md)), a small
curated tool set. Note: CopilotKit 1.61 only fetches MCP tools when the runtime is
given an `actions` array (`handleServiceAdapter → getToolsFromMCP`), so it passes
`actions: []` to enable that path for the automation server. (This is the gate that
previously left the chat with **no** MCP tools at all.)

---

## Interactive UI: MCP‑UI and MCP Apps (`src/lib/mcp/ui.ts`)

Two conventions exist for a tool that wants to show a UI, and BOS supports both.
Either way the result is encoded into one `MCP-UI…` marker string
(`encodeMcpUi`/`parseMcpUi`) and rendered by `components/agent/v2/McpAppFrame.tsx`
in a **sandboxed iframe** (no `allow-same-origin` — a third‑party document stays in
an opaque origin).

| | **MCP‑UI** | **MCP Apps** (SEP‑1865) |
|---|---|---|
| Where the HTML is | **embedded** in the tool result, as a `resource` content item | a **separate** `ui://…` resource |
| What the tool declares | nothing | `_meta.ui.resourceUri` on the tool definition |
| How BOS gets it | `extractContent()` in `client.ts` | `resources/read`, on render, via `GET /api/mcp/ui` |
| Payload field | `html` / `url` | `resource: { server, uri }` |

**The MCP Apps branch deliberately carries a reference, not the document.** The
marker string *is* the tool result: the model reads it and it is persisted with
the conversation. A real app's single‑file bundle runs to hundreds of kilobytes of
markup the model cannot act on (the reference server's dashboard is 319 KB), so
only the tool's own `text` and `structured` output are spent on context and
`McpAppFrame` fetches the document when the card renders.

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

- **The server is host‑supplied.** It comes from the payload BOS encoded when the
  tool ran, never from the app, so a third‑party document cannot name a different
  server than the one it came from. The app sends only a tool name and arguments.
- **The agent's allowlist still applies.** The route delegates to
  `callServerToolRaw()` — the same function `mcp_tool_call` uses. It is not a
  softer door into the gateway; it is the same door.

`callServerToolRaw()` is where the call policy now lives (allowlist, tool lookup,
schema validation, adapter, timeout); `callServerTool()` is a thin wrapper that
adds the agent‑facing string/marker encoding. One gate, two callers — a
duplicated gate is how one copy eventually drifts into a weaker one.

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

**GET `/api/mcp/ui?server=<name>&uri=<ui://…>&agent=<id>`** → `{ html, mimeType }`
resolves an MCP app's declared resource. A thin delegate over
`readServerResource()`, so the agent's server allowlist is enforced on it exactly
as on every other gateway entry point.

Config UI: **Settings → MCP Servers** (`src/components/apps/settings/McpServersTab.tsx`,
registered as the `mcp` namespace) — CRUD for all three transports, a **Description**
field, custom headers/env editors, a **Test** button, and JSON import. Agent actions
(`McpActions.tsx`): management — `listMcpServers` / `addMcpServer` / `removeMcpServer`;
usage (the gateway) — `findTools` / `listMcpServerTools` / `callMcpServerTool`. The MCP
panel (`InfoPanel.tsx`) lists servers and probes each for live status.
