# Sub-agents & delegation (and how Claude Code runs)

The assistant delegates substantive work to **sub‑agents**. Definitions live under
`src/lib/agent/subagents/`. **Critical:** all development is done by **Claude**
sub‑agents, never the local provider.

---

## Definitions (`subagents/store.ts`, `types.ts`)

A sub‑agent is `data/agents/<id>/AGENT.md` — markdown with frontmatter
(`name, description, type, model?, subagent_type?, tools?`) and a body (the system
prompt). Parsed/serialized by `subagents/markdown.ts`.

```ts
type SubAgentType = "local" | "claude";
interface SubAgent {
  id; name; description; type; systemPrompt;
  tools?: string[]; model?; subagentType?; ephemeral?;
}
```

**Seeded defaults** — every subfolder of `seed/agents/` is **reconciled** into
`data/agents/` per id on boot (`applySeedAgent`): seeded when absent, refreshed
when BOS's own copy is provably untouched and the shipped version has changed,
and archived to `data/agents/.archive/` when the seed drops the id. A locally
edited agent is never written to. See
[Seed reconciliation](../self-improvement/self-improvement.md#seed-reconciliation)
for the `.seed-rev` stamp, the one-time migration it needs, and why skills work
the same way.

| id | type | role |
|---|---|---|
| `assistant` | local | the default main‑chat **personality** |
| `default_agent` | template | shared prompt prepended to agents with "include default prompt" on |
| `researcher` | local | web research + summaries |
| `build-studio` | local | authors specs under the store's active method; delegates implementation |
| `architect` | local | writes a design at the path it is given, grounded in BOS's own subsystems |
| `architect-reviewer` | local | independent second pass on a design, verified against real source; writes the review file |
| `ui-designer` | local | turns requirements into a `mockup.html` in the unit's own folder, in the project's design system |
| `conversation-reviewer` | local | reviews a past conversation for behavioral problems |
| `devops` | local | resolves git conflicts the scripted pipeline couldn't; escalation only |
| `developer` | **claude** | build apps / modify BOS source (repo‑scoped tools) |

### BOS design roles (089)

`architect`, `architect-reviewer` and `ui-designer` are BOS's own and serve
every method; each loads one method-neutral skill (`bos-architecture`,
`bos-architecture-review`, `bos-ui-design`), which is the one definition of
"BOS-correct" for its role — SOLID as AGENTS.md applies it, test-first, no
workarounds. The contract is the same for all three:

- **The delegator names the inputs and the output**: the files that hold the
  requirements (and the mockup, the design), the design system for a mockup
  (BOS work: the style guide), and the exact path to write. The agents name no
  method's files, so spec-kit, OpenSpec and BMAD can all use them.
- **The artifact is the deliverable; the reply is a receipt** — `Wrote: <path>`,
  `Verdict: <one line>`, `Open questions:` — so a delegation does not grow the
  delegating conversation. Read the file for the content.
- The reviewer writes its review file (it used to answer in its reply, so
  spec-kit's `review` phase could never be done).

The Devil's Advocate is retired: a sub-agent cannot interview the user, so
`grill-me` (bundled, MIT) runs in the main conversation, in a method's clarify
step.

Each conversation carries its own agent id (per‑conversation, the ONLY source of
truth) — there is no global "active agent". A conversation's personality is the
`systemPrompt` of its agent; editing it goes through `setAgentSystemPrompt`.
Ephemeral agents run without being persisted. One sent to
`/api/subagents/delegate` (`ephemeral: { name, systemPrompt, tools, deferredTools,
skills, type }` — what a Workflows step sends) is built by `ephemeralAgentFrom`
(`src/lib/agent/subagents/ephemeral-spec.ts`), and every declared field reaches it:
its `skills` are listed in its system prompt (the index of those skills only —
an ephemeral agent's prompt is otherwise just its own) and, when its tool list is
explicit, declaring skills grants `skill_load` and `skill_read_file`; its
`deferredTools` are honoured by the headless gate. The route once kept only `tools`,
so a step's declared skills were silently dropped.

### Who sees which agent (057)

An agent's **visibility** is its own frontmatter's `visibility`, else its root's
(`picker` · `delegate-only` · `item`), and `discovery: false` turns find_tools
and find_agent off for it. Both are written to `AGENT.md` only when they are not
the default, so an edited copy keeps them. One merge across all roots by
precedence, filtered in one place (`store.ts`):

| Function | Includes | Used by |
|---|---|---|
| `listSubAgents()` | `picker` | the picker, the scheduler/Telegram/GitLab agent pickers |
| `listDelegatableAgents()` | all but `item` | `find_agent`, `agent_list`, a method pack's role check |
| `listResolvableAgents()` | all (but an item copy whose overlay is damaged) | `getAgent` (prompt composition, gates, MCP allow-lists), the surface-agent backstop |
| `listAllAgents()` | all, with the item (`{id, name, installed}`), `edited`, `itemDefaults` and `permissionsError` | Settings → Agents (`GET /api/assistant/agent?list=all`) |

All four read `resolveAgents()`, the **one composition point** (068): for the
item copy that won resolution it applies the user's permission overlay
(`data/agents/<id>/.permissions.json`) to the item's definition and stamps the
agent's `itemId` (derived, never stored). Every reader of
`tools`/`skills`/`mcp`/`deferredTools` therefore sees an item agent's
**effective** permissions. Writes go through **one writer**, `saveAgentChange()`
— behind `setAgentSystemPrompt`, `setAgentCapabilities`,
`setAgentUseDefaultPrompt` and `setAgentMeta`: an item copy's permission change
goes to its overlay, its content change to `AGENT.md` written from the
definition; any other agent keeps both in `AGENT.md`. See
[Item plugins §11](../plugins/item-plugins.md#11-the-agents-an-item-brings).

**One allow-list rule** (072) — `listPermits` / `filterPermitted`
(`src/lib/agent/agent-permissions.ts`): every allow-list (`tools`,
`deferredTools`, `skills`, `mcp`) permits **exactly the ids it names**; an
absent list and an empty one permit **nothing**. It is the same for BOS's own
agents (seeded, the user's, a pack's), an installed item's and an ephemeral
one, and it is read the same by every reader — the run's gate, the prompt's
skills and MCP blocks, the MCP gateway (`allowedServers`, the `mcp_*` tools,
`sdk.mcp`) and Settings' grids, which draw a list literally. An ephemeral
delegation inherits its parent's lists. (Before 072 an empty `skills` list, and
a BOS agent's empty `mcp` list, read as *everything* — 011's "back-compatible"
default; 13 agents carried every library skill in their prompt that way.)

**Skill entries.** A `skills` entry `item:<id>` permits every library skill that
installed item brings, read through the same `listPermits` (073). A spec
**method's** skills are not library skills at all: a run gets a method from its
conversation's work context, or from the agent's `methods` list, or because the
agent is the pack's own — one selection, `selectRunSkills`
(`src/lib/agent/skills/run-skills.ts`), for every run kind. A named or ephemeral
delegation composes the `methods` block from the delegating run's conversation;
a headless ephemeral agent from its in-run agent and conversation. See
[method packs](../method-packs.md).

A new agent made by `createSubAgent` without a tools list is given every tool,
**written explicitly** — a named list, not a reading of an absent one; its
skills and MCP servers start empty. That default is a human's: Settings → Agents.

**Creating never replaces.** An id another agent already holds — in
`data/agents/`, the seed, an item, a pack — is refused with `AgentExistsError`,
naming it: `POST /api/subagents` and `POST /api/assistant/agent` answer **409**,
`agent_create` an in-band `Error: agent_create: …`. Before, `createSubAgent` wrote
over `data/agents/<id>/AGENT.md`, so `agent_create({ name: "build-studio" })`
silently replaced a seeded agent's prompt and permissions.

**An agent grants only what it has.** `agent_create` resolves the calling agent
(`agentOfRun` — the persisted agent, else a headless run's in-run one) and
refuses, naming each id, a `tools` / `deferredTools` / `skills` / `mcp` /
`methods` its own lists do not permit (`permitsBeyond` in
`src/lib/agent/agent-permissions.ts`, read through `listPermits`; its `tools`
and `deferredTools` are one pool). With no `tools`, the new agent gets the
creator's tools — never every tool, which made `agent_create` + `agent_delegate`
a way around any allow-list (`tests/agent/agent-create-no-escalation.test.ts`).

**An item's agent** (`visibility: item`, copied in by the bundled-asset seeder)
runs only in its item's own conversations: `refuseItemAgent` answers
`Error: <caller>: "<id>" belongs to the item <name> and runs only in that item's
own conversations; it cannot be delegated to` in `delegateToAgent`
(agent_delegate, dev_delegate), in `runSubAgent` (the scheduler, Telegram,
GitLab triage) and in `POST /api/subagents/delegate`, which answers 403 **before**
it opens its stream. A RUN of it is refused the same way outside its item's
conversations (062 A-8): `startAssistantRun` (`refuseItemAgentOutside`) throws
a `RunRequestError` 403 — `POST /api/assistant/runs` answers it — unless the
conversation is `app.<its item>.<uuid>`. Which item an agent belongs to is BOS's own record — the
copy's provenance `contentHash` (`itemAgentCopies`, `bundledAssets.ts`; asked
through `itemOfAgent(id)`, by exact id), never the agent's claim; a user's own agent of the same id that kept a conflict has no
`contentHash` and is never the item's. Uninstall removes every copy the user did
not edit and keeps — and reports (`keptAgents`) — the edited ones, still
`visibility: item`.

**Editing a pack's agent** (`agentWriteDir`, Q-11) writes the pack's overlay,
`data/method-packs/<pack>/agents/<id>/`, so it stays a customisation of the pack
and keeps receiving the pack's upgrades for everything else; anything else is
written to `data/agents/<id>/`.

---

## Routing: two different engines depending on who's calling (025-agent-delegation-v2)

There are now two distinct entry points into `runSubAgent(agent, task, opts)`
(`subagents/runner.ts`), and only one of them still uses that function at all:

- **Chat-initiated delegation** — the `agent_delegate` / `dev_delegate` tools
  (`src/lib/assistant/tools/server/subagents.ts`, `dev-delegate.ts`) called by a
  live assistant run — does **not** go through `runSubAgent`. It goes through
  `src/lib/assistant/tools/server/delegate-common.ts`'s `delegateToAgent()`,
  which branches on `agent.type`:
  - **`type:"local"`** → `delegate-local.ts`'s `runLocalDelegation()` →
    `src/lib/assistant/inner-loop.ts`'s `runInnerLoop()` — a **second invocation
    of the exact same `runAgentLoop`** the primary run uses (blank in-memory
    transcript, same tools/timeout/`awaitFrontendResult` as the parent run, see
    `docs/dev/assistant/overview.md`). This replaced the old `runToolLoop`
    (`llm.ts`) path entirely for chat delegation.
  - **`type:"claude"`** → `runClaudeAgent` (`claude-runner.ts`), unchanged — see
    below.
  A depth guard (`checkDelegationDepth`, `MAX_DELEGATE_DEPTH = 2`) rejects a
  delegation nested more than two inner loops deep, uniformly across every
  delegation kind, and logs the rejection (`assistant.delegate`).
- **Non-chat / headless callers** — the workflow runner, scheduler executor, the
  Telegram agent router, and `/api/subagents/delegate` — have no live `Run` or
  `ToolContext` to share, so they still call `runSubAgent()` directly.
  `runSubAgent`'s `type:"local"` branch is `runner.ts`'s own `runLocalHeadless()`,
  which *also* now runs a real `runAgentLoop` (not `runToolLoop`) — built with a
  synthetic headless `runId`, an always-open `AbortController`, and
  `awaitFrontendResult` hard-wired to `{kind:"timeout"}` (there is no browser to
  dispatch a frontend tool call to). It imports `agent-loop.ts`/`registry.ts`/
  `gate.ts`/`model-turn.ts` **dynamically** to avoid a real circular dependency
  (`registry.ts → subagents.ts → delegate-common.ts → runner.ts → registry.ts`).
  `type:"claude"` still goes to `runClaudeAgent`, same as the chat path.

  **A caller's tool ceiling (`opts.toolPolicy`, `RunToolPolicy` in
  `src/lib/assistant/tool-policy.ts`).** A headless caller whose task carries text the user
  did not write — GitLab triage, where anyone who can comment on the project
  writes it — decides what the run may reach, on top of the agent's own
  allow-list: the gate is the agent's `allow` ∩ `toolPolicy.allow` (so a tool
  outside it is neither offered nor executable, through the one
  `isToolOffered`), and `toolPolicy.refuse(tool, args)` can veto a single call
  (it answers `Error: <tool>: <reason>`). The agent loop is the one enforcer
  (`runAgentLoop`'s `toolPolicy`) and puts the policy on every server tool's
  `ToolContext`; a delegation's inner loop (`runInnerLoop`) takes it from there,
  so the limits hold in every delegation, however deep. A `type:"claude"`
  agent's tools are Claude Code's, not BOS's gate: a run with a policy refuses
  to BE one, and a delegation to one from such a run is refused while the dev
  harness carries MCP servers (`includeInDevHarness`), whose calls the veto
  could not see (`delegateToAgent`). See
  [GitLab triage](../integrations/gitlab-triage.md) §8c.

  **Headless ephemeral tool fidelity (ADR-12, Workflow Manager service-tools):** a
  `type:"local"` EPHEMERAL agent (supplied inline, never persisted) gets a gate built
  from its in-memory object — `gateFromAgent(agent)`, not `gateFor(id)` (a `getAgent(id)`
  lookup is undefined for it). It honors its declared `deferredTools` (so `find_tools` can
  discover them — see the onEvent note below for how the gate reaches the discovery tool).
  A NAMED agent gets `gateFor(id)` and an empty deferred set (headless = fully visible,
  no discovery round-trip). `headlessGate` filters both down to **server-executable**
  tools, because `awaitFrontendResult` is hard-wired to `{kind:"timeout"}` here.

  **There is no frontend-VFS bridge any more.** ADR-12 added one —
  `bridgeEphemeralFrontendTools` — because `file_read`/`file_write`/… were
  frontend-execution tools that a headless run had no browser to dispatch to. It was
  keyed on `agent.ephemeral`, which left the identical hole open for every headless
  NAMED agent: Build Studio could not create a file at all, while `find_tools` (reading
  the persisted `AGENT.md`, not the enforced gate) kept advertising `file_write` — one
  production run burned 2.3 hours and 69 tool calls on it (EHS-0026). All eleven
  `file_*` tools are ordinary server tools now, so the allowlist filter simply keeps
  them for named and ephemeral agents alike and no bridge is needed.
  See [file tools](../file-tools/file-tools.md).

Three delegation **kinds** share the same `runInnerLoop` primitive and only
differ in how their gate/system-prompt are resolved
(`src/lib/assistant/delegation-gate.ts`):
- **named** — a persisted `data/agents/<id>/AGENT.md` agent (`agent_delegate`/
  `dev_delegate` by id), gate = `gateFor(agentId)`.
- **ephemeral** — a one-off agent whose name/description/systemPrompt/tools are
  supplied inline in the `agent_delegate` call itself, never persisted.
- **surface** — a window-scoped delegate an open app registers for its own
  lifetime (e.g. UI Preview's "Generative UI Agent", `src/apps/ui-preview/
  index.tsx` + `src/lib/assistant/client/surface-agents.ts`'s
  `registerSurfaceAgent()`), discoverable via `find_agent`/`agent_list` only
  while that window stays open, scoped to that surface's own tools
  (`ui_preview_render`, etc.). A surface agent's derived id is checked against
  the persisted roster at registration time (client-side, primary check) and
  again at run-start (`start-run.ts`'s server-side backstop) — either
  collision is logged (`assistant.surface-agents`) and the surface agent is
  dropped, never silently merged with a same-named persisted agent.

### Continuing a delegation (080)

A local delegation — named, ephemeral or surface — is no longer one-shot. Its
inner transcript (`runInnerLoop`'s final `messages`) is kept in the
conversation's file under `delegations[<id>]` (`src/lib/assistant/delegations.ts`;
the one reader and writer is `read/updateConversationDelegations` in
`conversation-store.ts`, through the conversation's queue and lock), and its
result header names it:

```
[Implementer · local] 3 step(s) · continue: "d-1a2b3c4d5e"
```

`agent_delegate { continue: "d-…", task }` re-engages **the same sub-agent**. The
delegation is rebuilt through the path that launched it (`delegateToAgent` /
`delegateToSurfaceAgent` with the stored record), so it gets its current gate,
prompt and model, and runs on the kept transcript plus the new task. This is what
BMAD's Build asks for when it sends "patch" findings back to its implementer.

- A conversation keeps the **20 most recent** delegations. An unknown or dropped id
  is an error that lists what is kept.
- A delegation that is running cannot be continued; one transcript has one writer.
- `continue` together with `agent` or an ephemeral spec is refused.
- A Claude-type (external harness) delegation keeps no transcript in BOS and
  offers no id. A run with no conversation file (a headless run's ephemeral id)
  offers none either.
- The transcript lives and dies with the conversation: deleted, copied and
  access-controlled with it.

### Hooks in a delegation (057)

A delegation gets the hook sets whose scope opts in to its kind — and only those.
`runInnerLoop` asks the one selection function, `selectRunHooks`
(`src/lib/assistant/run-hooks.ts`), with `runKind` `named-delegation`,
`ephemeral-delegation` or `surface-delegation` (`InnerLoopSpec.kind`), and with
the **parent's** `runId` and `conversationId`: a delegation runs inside its
parent's conversation, so it has the parent's owner. A set with no scope applies
to BOS-owned chat runs only (`DEFAULT_HOOK_SCOPE`), so none of BOS's own sets —
feature-branch, voice-mode, the built-in plugins — reaches a delegation; an
item's set reaches one only if its declared `runKinds` name that kind. A headless
`runSubAgent` run is selected the same way with `runKind: "headless"`, and a
`type:"claude"` delegation has no agent loop and no hooks. See
[Plugin pipeline §4](../plugins/plugin-pipeline.md#4-scopes-and-the-one-selection-function).

**Hooks see the delegated agent; tools act as the parent.** The hook context's
`agentId` is `InnerLoopSpec.hookAgentId`: the delegated agent's id for a named
delegation (`def.id`, `delegate-common.ts`), the parent's for an ephemeral or
surface agent, which has no persisted id. The loop itself still runs with the
parent run's `agentId`, so the delegation's tools (`ToolContext.agentId`) act as
the parent, as before 057 (see the Agent Delegation owner spec).

`onEvent` streams the inner run's tool activity live in both paths (used by
`/api/subagents/delegate` for headless callers). For the chat path the inner
loop (`inner-loop.ts`) reshapes it into nested progress entries forwarded over
the delegating call's OWN `tool_progress` channel (no new run-event type,
FR-007): each nested `tool_call` start as the legacy `{ tool, input }` shape —
now also carrying the inner `callId` — and, since 045 US2, each nested
`tool_result`/`tool_cancelled` as a typed entry (`{ tool, type, callId,
result? }`), so a running delegation streams its nested completions
individually and the card matches each result to its start by inner `callId`,
not by tool name. The terminal result of the LOCAL path encodes the same
per-child data — `result?`/`status?`/`nested?` on the widened `NestedEvent`
(ADR-3 / B1) — so the done delegation's child-card tree also rebuilds after a
reload; the claude/OpenCode harness stays starts-only (it reports its final
text once, never per-tool results) and encodes `status: "done"` with no
per-child result. (See [Actions & tools](actions-and-tools.md)'s
`nested-events.ts` and the `ToolCardSections.tsx` rendering.)
That tree is for the cards only: the delegating agent's model reads the result
**without** it (`withoutNested`, applied in the loop's `forModel`), i.e. the
header and the sub-agent's report. A sub-agent that reads a lot of source
would otherwise hand its parent megabytes of nested output, which is how a
review's report came to be blanked by compaction the moment it returned.
The headless (`runLocalHeadless`) path additionally emits enriched
events so a consuming service can log the full agent-execution stream —
`{ type:"tool_result", name, result, ok }` (ok/error forwarded from the loop's
in-band `Error: …` convention, not re-derived), `{ type:"reasoning_delta", delta }`,
and `{ type:"final_text", text }` (ADR-13, Workflow Manager service-tools).
`/api/subagents/delegate` forwards these as NDJSON lines alongside the legacy
`{type:"tool"}` (per tool call) and the terminal `{type:"done", result, text}` /
`{type:"error"}` lines — the `done` line also carries the agent's final response
text as `text` (additive; `result` is unchanged) — preserving the pre-patch
`{type:"tool"}` shape for backward compatibility.
The headless run also registers the ephemeral agent in a tiny runId-keyed in-run
registry (`subagents/in-run-agents.ts`) so `find_tools` (tools/server/discovery.ts)
can resolve its gate from that object; named runs are never registered, so named
discovery still resolves via `gateFor(agentId)`. `featureBranch` still drives
source-edit ownership for the `type:"claude"` path — see below.

Every delegation's start/finish is logged to `assistant.delegate` (kind,
agentId, depth, steps, reason — never the task string or tool
arguments/results), queryable in Settings → Logs, filterable by `component` and
`conversation`.

---

## Tools a sub-agent may use

`subagents/tools.ts` (the old `SUBAGENT_TOOLS`/`DEV_TOOLS`/`toolsFor()` split)
was retired — there is now **one** tool registry
(`src/lib/assistant/registry.ts`) shared by the primary run and every
delegation kind. What a given agent may call is just its resolved **gate**
(`src/lib/assistant/gate.ts`'s `gateFor(agentId)` / `gateFromAgent(agent)`):
the intersection of the agent's own `tools`/`deferredTools` ids against that
registry, plus Settings description overrides. An ephemeral delegation's gate
(`ephemeralDelegationGate`) is filtered further to **server-execution-only**
tools (no frontend/Tier-2 tools — there's no dedicated UI surface for an
ephemeral agent to dispatch them against).

- The dev-only tools formerly in `DEV_TOOLS` still exist, just as ordinary
  registry entries an agent opts into via its `tools` list: `bos_source_list` /
  `bos_source_read` / `bos_source_search` (`src/lib/assistant/tools/server/
  dev-source.ts`, via `src/lib/dev/repo-fs.ts` — read‑only, jailed to the repo
  root by the one path jail, so a symbolic link cannot lead out of it, and
  refusing BOS's data directory — `dataDir()`, the canonical data dir and the
  data clones sit inside the checkout and hold the user's secrets;
  `tests/assistant/bos-source-jail.test.ts`) and `dev_git_status`.
- `run_command` (sandboxed exec) and `dev_delegate` are still built **per run**
  (not static registry entries) with a `(browser‑session, agent)` sandbox key
  — see [Command Execution](../run-command/run-command.md).
- An agent id that lists a tool id **not** in the registry is never silently
  dropped: `unresolvedToolIds()` flags it, `gateFor`/`gateFromAgent` logs a
  warning (`assistant.agents`), and Settings → Agents surfaces it per-agent
  (`GET /api/subagents`'s `unresolvedToolIds` field) so a stale reference (e.g.
  a tool renamed or removed since the agent's `AGENT.md` was last edited) is
  visible instead of just quietly doing nothing.

---

## How the dev agent runs (`claude-runner.ts` + `devharness/harness-config.ts`)

`getHarnessConfig()` resolves the `dev-harness` namespace to
`{ mode:"cli", tool:"claude"|"opencode", cwd } | { mode:"mcp", server }`, where
`cwd` is derived from the running BOS process. The user cannot configure it; source
edits are always re-pointed to the Supervisor preview worktree before the harness
starts. Only the binary and event parsing differ — the Supervisor worktree,
build‑gate, and staging are harness‑agnostic.

- **`cli` tool `claude` (default & recommended):** spawn
  `claude -p <task> --append-system-prompt <agent prompt> --output-format
  stream-json --verbose --dangerously-skip-permissions`. BOS parses the stream‑json
  (`type:"assistant"` → `content[].tool_use` for live events; `type:"result"` →
  `result`/`is_error`).
- **`cli` tool `opencode`:** spawn `opencode run <prompt> --format json --dir <cwd>
  --auto [--model …]`. OpenCode has no inline system‑prompt flag, so the agent
  prompt is **prepended to the message** (like the MCP path) to avoid writing an
  `opencode.json` the Supervisor would commit. BOS also aligns `PWD` with `<cwd>` so
  OpenCode cannot resolve the base checkout when the Supervisor supplied an isolated
  preview worktree. BOS parses the newline‑delimited events (`tool_use` → `part`
  `ToolPart` for live events, de‑duped by `callID`; `text` → cumulative `part.text`
  per id = final output; `error`).
- Both CLI tools: permissions skipped → **run sandboxed (e.g. Docker)**; files are
  `git add`‑ed afterward as a backstop; ~590s timeout.
- Both CLI tools are started with `start()` from `@/lib/process`, so they run
  under BOS's **process helper** rather than as children of the server (spec
  058). Stop still works the same: the run's abort handle sends SIGTERM, then
  SIGKILL after 5 s. A helper that dies under a run ends it with `<cli> stopped:
  process helper exited …`, which is distinct from the `harness-unavailable:`
  message for a CLI that could not be started.
- **`mcp`:** connect to a Claude Code MCP server (stdio `claude mcp serve` or remote
  HTTP/SSE) and drive its `Agent` tool with a generated `subagent_type`. For source
  edits, only stdio MCP is allowed because BOS can spawn it in the Supervisor's
  preview worktree; remote MCP is refused because BOS cannot enforce its working
  directory. ⚠️ The
  `Agent` tool only spawns sub‑agent types **registered at the harness's startup**;
  if none match it returns `HARNESS_UNAVAILABLE` and the CLI path is preferred.
  (OpenCode is **CLI‑only** here — it isn't exposed over this MCP `Agent` path.)

### Provider selection & MCP-server inclusion (`devharness/provider.ts` + `devharness/generate-config.ts`, `029-settings-dev-harness`)

On top of the credential-file login above, Settings → Dev Harness lets the user pick
a per-CLI **provider** — Claude: `credential-file` (pasted login, unchanged) |
`api-key` | `oauth-token` (a `claude setup-token` token) | `bedrock` | `vertex`;
OpenCode: `credential-file` (`auth.json` login, unchanged) |
a named `provider` — and any MCP server (`src/lib/mcp/`) can be flagged
`includeInDevHarness` (default `false`) to fold it into the harness too.
`regenerateHarnessConfigFiles()` (`generate-config.ts`) reads both and **generates**
(full replace, never merged) three files under the harness `HOME` — **not** the
`cwd`/worktree, so this is unrelated to (and doesn't reintroduce) the "avoid writing
an `opencode.json` the Supervisor would commit" concern above:

- `.claude/settings.json` — Claude's provider `env` block (`ANTHROPIC_API_KEY`,
  `CLAUDE_CODE_USE_BEDROCK`, etc.).
- `.claude.json` — Claude's `mcpServers` (**not** `settings.json` — Claude Code
  doesn't read MCP servers from there), from every `includeInDevHarness` server.
- `.config/opencode/opencode.json` — OpenCode's `provider`/`model` fields plus its
  `mcp` block, from the same server list. If a **Context window** was set for the
  OpenCode model, it's also written as that provider's
  `models.<modelId>.limit` — OpenCode has no way to know BOS's model
  catalog on its own, so without this it silently falls back to its own built-in
  default context size for the model, which can be wrong and let a run overflow.

  **That `limit` block always carries BOTH `context` and `output`.** OpenCode's
  schema requires the pair and rejects the whole config if either is missing —
  and a rejected config is not a degraded run, it is no run: the CLI exits in
  under a second, having done nothing. BOS emitted only `context` until
  2026‑09‑30, so filling in the single field labelled "Context window" was
  enough on its own to brick the Developer agent, with every `dev_delegate`
  dying on `Missing key provider.<id>.models.<model>.limit.output`.

  **Max response tokens** (`opencodeOutputSize`) is the matching setting, but
  the generated `output` key is deliberately *not* conditional on it being
  filled in — a blank field writes `DEFAULT_OPENCODE_OUTPUT_TOKENS`
  (`src/lib/devharness/limits.ts`, shared with the Settings tab so the
  placeholder can never promise a number the generator doesn't write).
  Requiring a second field to avoid a hard failure would just move the trap.
  One function, `modelLimit()`, builds every `limit` BOS generates, so the
  both-keys-or-neither invariant holds for all provider modes at once; an
  output size with no context size is the same bug with the fields swapped and
  emits nothing. See `tests/agent/devharness-opencode-limits.test.ts`.

  **The model is qualified exactly once.** The `model` field and the `--model`
  flag are both `<providerId>/<model>`, built by one function,
  `openCodeModel()` (`src/lib/devharness/provider.ts`). The setting may hold
  either form: the Settings tab's model list comes from `opencode models`, which
  prints ids already qualified, so a picked id is used as is and a typed bare id
  gets the selected provider. Both callers used to prefix unconditionally, so
  picking `LocalOpenAI/Qwen3.8-27B` from the list wrote
  `LocalOpenAI/LocalOpenAI/Qwen3.8-27B`. OpenCode cannot resolve that, and every
  `dev_delegate` failed with its generic `Unexpected server error` (2026‑11‑05).
  See `tests/agent/devharness-opencode-model-qualified.test.ts`.

A file is deleted (not left empty) when it has nothing to say — e.g. provider left
`credential-file` and no servers flagged — which is also how the harness's
`HOME`/`XDG_*` redirection gate knows there's something to honor: it checks
`hasClaudeCreds() || hasOpenCodeAuth() || hasGeneratedHarnessConfig()`
(existence of any of the three files above), not just the credential files, so a
provider- or MCP-only setup (no pasted credentials) still gets redirected correctly.

**The harness environment comes from one function, `harnessProcessEnv()`**
(`harness-config.ts`), which both CLI spawn sites (`claude-runner.ts` and the
Settings tab's `opencode models` probe) use. When the gate above is open — Dev
Harness configures the harness — it drops every `ANTHROPIC_*`,
`CLAUDE_CODE_USE_*` and `CLAUDE_CODE_OAUTH_TOKEN` variable the server itself was
started with, so the harness authenticates with the Settings alone. Without
this, BOS's own provider seed leaked through: `run-dev-supervisor.sh` exports
`.env`, `.env` carries `ANTHROPIC_API_KEY`, and Claude Code ranks that above the
`CLAUDE_CODE_OAUTH_TOKEN` in the generated `settings.json`. Every local
`dev_delegate` then failed with `Invalid API key`, however often the token was
regenerated, while Dokploy (no such variable) worked (2026‑11‑12). With the gate
closed (no Dev Harness customization), the ambient environment passes through
unchanged, which keeps a shell-configured local `claude` working. The stdio MCP
harness (`claude mcp serve`) starts from the MCP SDK's minimal default
environment, so nothing leaks into it, but it still gets the same `HOME`/`XDG_*`
redirection through its server `env`. Before this, it ignored the Dev Harness
settings entirely. See `tests/agent/devharness-ambient-anthropic-env.test.ts`.

---

## Delegation + the Supervisor (code candidates)

`runClaudeAgent` integrates with live version control:

- For source edits, `runClaudeAgent` refuses to run unless BOS is served under the
  **Supervisor** and the caller supplied a validated active `featureBranch`
  (`bos/<kebab-name>`). There is no in-place fallback: the harness must edit an
  isolated feature-branch worktree or fail without applying changes.
- The branch is resolved **server-side**, not exposed as an LLM tool parameter.
  Chat delegation (`delegate-common.ts`) resolves it in-process from the
  delegating tool call's own `ctx.conversationId` via
  `getConversationActiveFeatureBranch()` — never a parameter the model can set.
  Headless callers going through `/api/subagents/delegate` resolve it the same
  way from the conversation id in the request body. Automation may pass
  `featureBranch` directly to trusted server APIs. If no branch resolves, an
  in-band error is returned before Claude/OpenCode/MCP is spawned.
- It calls `supervisorBegin(featureBranch)` to provision (or **resume**) the
  isolated preview worktree (+ data clone), points the dev harness's `cwd` there,
  runs, then calls `supervisorBuild(featureBranch)` to build + health-gate the
  preview.
- Promote deletes the merged branch/worktree/instance. On Supervisor restart,
  `bos/*` branches are rediscovered as `not-built` previews and can be selected
  again from the toolbar.
- **`contentOnly:true`** (e.g. generating an app's HTML — a *content* op) MUST NOT
  provision a code candidate; the result is installed via `app_install` or
  `app_build` onto the feature branch's coupled marketplace worktree instead — the
  one marketplace of the user's that the branch's scope names. The run works in its own
  directory, `dataDir()/harness/content/<runId>/` (`contentOnlyWorkDir`,
  `src/lib/agent/subagents/content-workspace.ts`), never BOS's checkout — and that
  workspace is the only place `app_build` reads a project from, so a run's
  output, and nothing else of the server's, can become an item.
- BrowserOS source analysis or implementation MUST NOT use `contentOnly:true`.
  `contentOnly` is reserved for standalone app content generation, and the
  runner refuses source-shaped tasks submitted through that bypass.

See [Live version control](../self-modification/live-version-control.md).

### A failed run reads as a failure — the `[candidate]` note never overrides it

Two pure functions decide what the delegating agent is told, and both exist as
separate, tested functions because getting them wrong is silent:

| function | where | rule |
|---|---|---|
| `candidateNote({state, branch, failed, built})` | `subagents/claude-runner.ts` | only a run with `endedReason: "completed"` earns the **Promote** wording |
| `renderDelegationResult(toolName, result)` | `tools/server/delegate-common.ts` | `result.error` is surfaced whenever the run did not end `cancelled`, regardless of any output |

This is a repaired incident, not a style preference. OpenCode failed to start
(invalid config, 819 ms, zero files written) and the runner recorded it exactly
right — `endedReason: "error"`, the full error, `steps: 0`, `output: ""`. Then:

1. the candidate note was appended on the strength of the **build's** state
   alone, so the empty output became `"\n\n[candidate] Your changes are built as
   preview … then **Promote** to make it the base"`; and
2. the delegate surfaced `result.error` only `if (!result.output)` — which step 1
   had just made impossible.

A delegation that did nothing was reported as a promotable preview. The Build
Studio agent disbelieved the banner (it ran `dev_git_status` and saw zero files),
but with the real error gone it invented a plausible, wrong cause — "`dev_delegate`
is hardwired to BOS source, so the developer had no worktree" — and re-ran the
same failing delegation. AGENTS.md §1.2 names this the worst case: a swallowed
error that yields a plausible value.

Partial output is still reported *after* the error, never instead of it, and
`cancelled` (a user pressing Stop) keeps the normal shape so partial work reads
as partial work.

`TranscriptionWriter.finalize()` takes the same `endedReason` and closes the
transcript with `runEndLine()` — a failed run's record now says `— failed`
rather than `— completed` two lines under its own `↳ <agent> → error:` entry.
See `tests/assistant/delegation-error-surfacing.test.ts`.

---

## The CORE_POLICY contract (`src/lib/agent/config.ts`)

The always‑on policy mandates: delegate substantive tasks; **Claude for any
coding**; pick the right app path (simple static `app_install` vs. project `app_build`,
both as previews); modify BOS only via the `developer` agent (never via the VFS);
ask permission (`agent_request_claude`) before using Claude for a
**non‑dev** task; save durable memory but not transient failures; call
`skill_reflect` after non‑trivial tasks; keep the docs under `docs/usage`/`docs/dev` current.

---

## Recipe: add a sub-agent

`agent_create` action (a new id; within the creating agent's own permissions —
see "Creating never replaces" above), Settings → Agents, or add to `DEFAULTS` in `subagents/store.ts`. Use
`type:"claude"` for coding agents; give local dev agents the repo‑scoped `tools` ids
if they should edit source.
