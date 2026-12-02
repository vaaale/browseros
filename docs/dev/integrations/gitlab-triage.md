# GitLab: the webhook-only integration and its triage dispatcher

Spec: `user-specs/integrations/002-gitlab-integration/`. End-user page:
[`docs/usage/integrations/gitlab.md`](../../usage/integrations/gitlab.md).

The feature itself is small — a webhook handler, a two-registry registration, a
core event handler, a dispatcher, a seed agent and a seed skill. What makes it
worth a page is that it is the first instance of three patterns other work will
want, one of them is a trap that a careful implementer walks straight into, and
one of them (§4) is a trap a careful implementer already fell into.

```
GitLab project webhook
   │  POST + X-Gitlab-Token   (no cookie, no Authorization)
   ▼
Bastion                                        (multi-user deployments only)
   │  sha256(X-Gitlab-Token) → credentials-index → this user's container  (§4)
   ▼
/api/integrations/webhooks/gitlab/webhooks     (the generic receiver, unmodified)
   │  enable gate → connected gate → verify → dedup → receive
   ▼
GitLabWebhookHandler.receive                   adapters/webhook.ts
   │  issue/MR: action === "open"   ·   note: noteable_type === "Issue"
   ▼
emitIntegrationEvent → legacy-mapping → api.emit
   │  gitlab.issue.opened  /  gitlab.issue.noted  /  gitlab.mr.opened
   ▼
gitlab-issue-triage       (core headless handler, triage/handler.ts)
   │  subscribed to the PREFIX gitlab.issue.*
   │  prompt-ack, then void dispatchToAgent(record)
   ▼
dispatchToAgent           (triage/dispatch.ts)
   │  pick the task shape by record.type (fresh | resume)
   │  resolve agent → runSubAgent → INSPECT THE OUTCOMES
   ▼
Gitlab Issue Agent + gitlab-issue-triage skill
   │  mcp_tool_call
   ▼
the user's GitLab MCP server → GitLab
```

Source: `src/lib/integrations/services/gitlab/`, the panel under
`src/components/apps/settings/integrations/GitLab*.tsx`, seeds under
`seed/agents/gitlab-issue-agent/` and `seed/skills/gitlab-issue-triage/`.

---

## 1. Webhook-only: the `authless` manifest flag

A receive-only integration has nothing to connect to, which collides with two
framework assumptions that both read `state.connected`:

- the receiver route 404s when `!state.connected`;
- `WebhookSection`'s **Enable** button is disabled while `!connected`.

Nothing would ever set the flag, so a webhook-only integration is inert out of
the box. `IntegrationManifest.authless` fixes it at the platform level:
`readState()` derives `connected = true` for an authless manifest rather than
persisting one (`src/lib/integrations/state/store.ts`). Deriving on read, not
writing at registration, means flipping the flag off later cannot leave a stale
`connected: true` behind in `state.json`.

The manifest still carries an `oauthConfig` — the type requires one — pointing
at GitLab's webhook documentation. It is inert: the detail view is a dedicated
one that never renders an OAuth panel.

**Reuse note.** Any future receive-only integration sets `authless: true` and
gets the same behaviour. Do not add a second per-integration branch to the
receiver.

## 2. `mintSecret: false`: enabling a MANUALLY registered webhook

`enableWebhook` used to mint a secret unconditionally. That is right for Gmail
and Telegram, where BOS itself calls the provider during `onEnable` and the call
needs the secret to already exist.

It is wrong for a webhook the *user* registers by hand. The token is revealed
exactly once, on rotate — so a token minted silently at enable time is one
nobody ever sees, and every delivery then 401s against a secret that exists but
is unknown to both sides.

`enableWebhook({ …, mintSecret: false })` opts out; the POST route forwards
`body.mintSecret`, and `WebhookSection` takes a `mintSecretOnEnable` prop that
GitLab's detail view sets to `false`. **"Enabled, no token" is a real and safe
state** — the handler rejects everything until the user clicks Generate.

Both additions default to the old behaviour, so G Suite and Telegram are
unchanged.

## 3. Verification: plain match, and "no token" means reject

GitLab does not sign its deliveries. It echoes the configured secret verbatim in
`X-Gitlab-Token`, so `verify` is a timing-safe string compare —
`verifyEchoedSecret` (`src/lib/integrations/webhooks/verify.ts`), the one verify
of every echoed-secret provider — against the secrets accepted NOW
(`acceptedSecrets`, `webhooks/accepted-secrets.ts`): the primary, and the
replaced one for `PREVIOUS_SECRET_GRACE_MS` (**one hour**) after a rotation —
long enough for the user to paste the new token into GitLab and for deliveries
GitLab already queued to land, short enough that a token rotated because it
leaked stops working within the hour. Before this, nothing read `rotatedAt`
and a rotated-out token verified (and routed) until the next rotation.

"No token" REJECTS, for every echoed-secret provider (`verifyEchoedSecret`).
Telegram's handler once returned **true** when no secret existed anywhere — a
legacy-config accommodation that let any POST in as a Telegram update; it
refuses now too. For GitLab the state is not even unusual: with
`mintSecret: false`, "no token yet" is the state every GitLab user passes
through between Enable and Generate, and accept-all during that window would
leave the receiver open to anyone who guessed the URL.
`webhook.verify.test.ts` pins this.

## 4. Being verified requires being routed FIRST (the Bastion index)

§3 is the authoritative check, and it was correct from the first commit — but
for six weeks every delivery to a Bastion-fronted deployment got a **401 that
`verify` never produced**, because the request never reached the receiver.

A webhook delivery is an **unauthenticated inbound POST**: no session cookie,
no `Authorization` header. On a multi-user deployment
(`bastion/src/proxy.ts`) the only thing the gateway can route by is the
provider's secret header, resolved as `sha256(rawSecret)` against every
provisioned user's `data/system/credentials-index.json`
(034-secrets-authentication, `bastion/src/credential-routing.ts`). Nothing in
that path is GitLab-specific — but it has **two halves, and either one missing
produces the same 401**:

| Half | Where | Was missing for GitLab |
|---|---|---|
| the header is recognised as carrying a secret, and its receiver route named | `WEBHOOK_PROVIDERS` in `bastion/src/gateway-contract.cjs` (header, service, the one route the secret may reach) | yes — the header list named only Telegram's header |
| the container records `sha256(token) → service` | the handler, via `syncRoutingSecrets` | yes — the handler had no lifecycle hooks at all |

The reasoning that produced the gap is worth naming, because it is
plausible: *"GitLab webhooks are registered by hand, BOS never calls GitLab, so
`onEnable` has nothing to do."* True — and irrelevant. **The index write is
about inbound routing, not about calling the provider.** A handler that never
talks to its provider still has to be reachable.

**Telling the two 401s apart in the field** (the first thing to check on any
webhook-401 report):

| Response | Who sent it | Means |
|---|---|---|
| `401`, **empty body**, `WWW-Authenticate: Basic realm="BrowserOS"` | Bastion | the delivery never reached BOS — a routing problem |
| `401`, body `{"error":{"code":"unauthorized",…}}` | the receiver route | it arrived; `verify` rejected the token |

### The lifecycle, and why `onEnable` is not enough

`mintSecret: false` (§2) means the first token is minted by the explicit
**Generate token** action — a stock `rotate`, which happens *after* `onEnable`
has already run. A handler that indexed only in `onEnable` would index nothing,
forever. So the framework grew one hook:

- **`WebhookHandler.onSecretsRotated`** — called whenever the set of accepted
  secrets changes: by `rotateSecret` right after a new primary is minted
  (`reason: "rotated"`), and by the integrations daemon's sweep
  (`retireExpiredPreviousSecrets`, `webhooks/manager.ts`, every tick of the one
  elected poll process) once the replaced secret's hour is over
  (`reason: "previous-expired"`, `secrets` without `previous`). The sweep calls
  the hook FIRST and drops `previous` from the store only when it succeeded, so
  a failure is logged and retried on the next tick. A sweep rather than "at the
  next write": a webhook rotated once and left alone is never written again.
  Optional; Gmail doesn't implement it, Telegram re-registers the new token with
  `setWebhook` on a rotation.

GitLab implements three, all funnelling their routing work into one private
`applyRouting`:

| Hook | Makes routable |
|---|---|
| `onEnable` | whatever tokens already exist (restores routing after a re-enable) |
| `onSecretsRotated` | `rotated`: the new `primary` **and** the demoted `previous`; `previous-expired`: the `primary` alone — the replaced token's hash leaves the index |
| `onDisable` (also reached by delete) | nothing — every entry it registered is revoked |

**Exactly the tokens `verify` accepts are routable, and nothing else** — both
read `acceptedSecrets`. Both tokens for the hour after a rotation, because
`verify` accepts `previous` then and a delivery already in flight must still
get through the gateway to be judged; the primary alone after it. The
hashes are persisted in the webhook config's
`extras.routingSecretHashes` so teardown removes precisely what this handler
created, and `disableWebhook` no longer swallows a failing `onDisable` — a
silently-failed revocation leaves a withdrawn token routable while telling the
user it is gone.

The write/revoke policy itself lives in **one** place,
`src/lib/integrations/webhooks/routing-index.ts`, shared with Telegram (which
had it hand-written inline; that is how GitLab came to ship without it).

> **Adding another echoed-secret provider is both halves or neither.** A
> provider that *signs* rather than echoes — Gmail's Pub/Sub JWT — must use
> neither: there is no raw secret on the wire to hash.

The index is **never** authentication (FR-011). It tells Bastion which
container a credential might belong to; `verify` still decides. Pinned by
`webhook.routing-index.test.ts` and `tests/bastion/webhook-secret-header.test.ts`.

### The two `enabled` flags, and which hook reconciles them

A service carries **two** on/off flags in `state.json`, read by different code:

| Flag | Written by | Read by |
|---|---|---|
| `services.webhooks.config.webhook.enabled` | `writeWebhookConfig` | the receiver route — `false` ⇒ 404 |
| `services.webhooks.enabled` | whoever owns the service | Settings → Integrations: `serviceSummary()` counts `enabled !== false`, `integrationStatus()` paints the dot amber on any `enabled === false` |

They had drifted: `writeWebhookConfig` seeds a new service entry
`{enabled: false}` and then only ever writes inside `config.webhook`, so a
working GitLab webhook — deliveries returning 200 — was listed forever as
**"0/1 services enabled"** with an amber dot.

The fix is in `GitLabWebhookHandler.onEnable`/`onDisable`
(`setServiceEnabled`), **not** in `writeWebhookConfig`. Receiving webhooks is
this service's entire purpose, so its service-level flag should track its
webhook; Telegram's `bot` service also runs a poller, so *its* service-level
flag is deliberately independent of `config.webhook.enabled`, and syncing the
two in the generic layer would switch the bot off exactly when the user moved
it back to polling. Both halves are pinned —
`webhook.service-enabled.test.ts` and
`tests/integrations/telegram-webhook-service-enabled.test.ts`.

## 5. Loop prevention is two-part — and only half of it is a filter

`receive` emits for three things:

| Hook | Condition | Emits |
|---|---|---|
| issue | `action === "open"` | `issue-opened` |
| merge request | `action === "open"` | `mr-opened` |
| note | `object_attributes.noteable_type === "Issue"` | `issue-noted` |

The triage agent writes back to the issue — comments and labels — and GitLab
returns both to us. The two halves are handled completely differently, and the
reason is worth understanding before you touch either.

**Label edits: structural.** A relabel arrives as an `issue` hook with
`action: "update"`, which the `open` requirement excludes categorically. No
sender check, no timestamp window, no bookkeeping. The agent relabels freely.

**Comments: NOT filtered, on purpose.** A comment is how a human drives this
pipeline from GitLab (R7) — answering a `Needs Input` question, giving feedback
on a `Needs Review` deliverable — so a note on an issue is a *trigger*, not
noise. But the agent's own comment and a human's are **the same webhook**:
same `object_kind`, same fields, differing only in `user`. BOS cannot evaluate
`user`, because it holds no GitLab credential and does not know which account
the agent's MCP token acts as (R1/R4). So it does not try.

The agent does. It asks the MCP server who the token is, and when the newest
note is its own it posts nothing and changes no label. That is the whole of the
self-termination, and it lives in
`seed/skills/gitlab-issue-triage/references/notes.md`.

> **If you are here because the agent is talking to itself, the fix is in the
> skill, not in this file.** Adding an author filter to `receive` would mean
> teaching BOS the agent's GitLab username and keeping it in sync — exactly the
> credential knowledge R1/R4 keep out, and it breaks the moment the user swaps
> the token.

**The cost, stated plainly:** each comment the agent posts buys one extra
dispatch, which is a read-only run that does nothing. A Bug pipeline that
comments three times costs three no-op runs. The chain cannot grow — a no-op
writes nothing, so it produces no further note — and the skill's "one reply per
dispatch" rule stops a *responding* run from fanning out.

## 6. Two registries, two registrations

`gitlab/webhooks` is registered **twice**, and both are load-bearing:

| Registry | Who reads it | What breaks without it |
|---|---|---|
| `webhooks/registry.ts` | the receiver route | `404 no_handler` — deliveries are refused |
| `actions/adapter-registry.ts` | `GET /api/integrations` → the settings UI | the panel shows "Webhooks aren't available for this service yet" and never calls the endpoint |

The second is a zero-method `ServiceAdapter` whose only job is to carry
`capabilities: { webhook: true }`. GitLab has no callable methods because BOS
never calls GitLab — the agent does.

## 7. The handler is a thin dispatcher

`triage/handler.ts` registers one core headless handler
(`registerCoreExecutor` + `api.register({ declaredBy: "core" })`) — the same
mechanism `src/lib/self-heal/spine-handler.ts` uses, and the only in-process way
to own a core headless handler.

Three details are not interchangeable with their obvious alternatives:

- **Prompt-ack, fire-and-forget.** The kernel races a core executor against
  `timeoutMs` (30 s) and retries a timeout up to three times. A triage run is
  minutes of model work and side-effectful MCP writes, so awaiting it here would
  not merely be slow — it would comment on and relabel the same issue three
  times. The executor returns immediately; `void dispatchToAgent(record)` is the
  detached work.
- **The `gitlab.issue.*` prefix — and only that prefix.** Two events reach this
  handler: `gitlab.issue.opened` (a new issue → the fresh task) and
  `gitlab.issue.noted` (a comment → the resume task). **One** handler covers
  both deliberately: the Event Viewer toggle then means all of it rather than
  half, and the per-handler FIFO queue serializes a fresh run and a resume on
  the same issue instead of racing them. The prefix stops at `issue` because
  `gitlab.*` would sweep in `gitlab.mr.opened`, which gets no built-in workflow
  (Q1).

  A prefix also means event types nobody has written yet will arrive here. The
  executor asks `isTriageEventType(record.type)` — the dispatcher's own table,
  not a second copy of the list — and acks without running when the answer is
  no. Guessing the fresh task for a future `gitlab.issue.closed` would restart
  finished work and re-comment on it.

  This is also why `legacy-mapping.ts` **pins** `issue-noted →
  gitlab.issue.noted`: the systematic derivation would have produced
  `com.bos.gitlab.webhooks.issue-noted`, outside the prefix, and nothing would
  ever have been dispatched.

- **The branch on `record.type` lives in the dispatcher.** The two triggers
  differ only in the task text, and task text is the dispatcher's subject.
  Putting the branch here would give this file a second copy of the type list
  to drift from.
- **`enabled` is omitted from the registration.** `api.register` is an
  idempotent upsert that preserves a previously-set `enabled` *only when the
  caller does not pass one*. `enabled: true` looks like a harmless default and
  would re-enable the handler on every restart, quietly undoing the user's
  decision to turn it off — the decision the whole event/handler split exists to
  respect.

The handler holds no triage logic at all. Classification, the workflow, and
every GitLab write belong to the agent and its skill.

## 8. The trap: failure is detected POST-RUN, from outcomes

**This is the one thing to read before changing `triage/dispatch.ts`.**

The natural shape for "the agent could not reach GitLab" is:

```ts
try { await runSubAgent(agent, task) } catch { emitFailed("mcp_rejected") }   // WRONG
```

It never fires. Three layers each convert a failure into data:

1. `callServerTool` (`src/lib/mcp/gateway.ts`) returns `{ error }` for a missing
   or unreachable server;
2. the `mcp_tool_call` tool (`tools/server/mcp.ts`) hands that to the model as
   an `Error: …` **string**, and the agent loop's contract is that runs never
   die of tools;
3. `runSubAgent` itself catches a genuine crash and returns it as a result.

So an agent with **no GitLab MCP server at all** produces a perfectly clean
`{ endedReason: "completed", error: undefined }`. The `catch` block is dead
code, `run.error` is never set, and the `com.bos.gitlab.triage.failed` event
FR-016/SC-007 promises is never emitted. The user sees an untouched issue and
nothing anywhere explaining why. (This was caught in design review, after a
revision had already shipped the try/catch version on paper.)

The dispatcher therefore inspects the run's **outcomes**:

| Condition | Detection | `reason` |
|---|---|---|
| Agent missing | `getAgent(id)` → undefined | `agent_not_found` |
| Model/provider failure | `run.error` or `endedReason === "error"` | `run_error` |
| Empty run | **zero** `tool_result` events | `no_output` |
| GitLab never tried | tool results exist, but **none** is an `mcp_tool_call` | `mcp_not_attempted` |
| GitLab refused | `mcp_tool_call` results exist and **none** came back `ok` | `mcp_rejected` |
| Reached GitLab | ≥1 successful `mcp_tool_call` | — success |

`onEvent` collects the `tool_result` events; `ok` is the runner's own forward of
the loop's `Error: …` convention. The three no-GitLab rows are one partition of
that single collection — total, how many were `mcp_tool_call`, and how many of
those were `ok` — checked shortest-run-first.

They are separate because each has a **different fix**, and this is the
correction issue #31 forced. Before it, all three collapsed into one
`no_gitlab_mcp` whose `cause` read "the run finished without a single successful
GitLab MCP call — the agent has no usable GitLab MCP server". For #31 that was
not merely vague but false: the run (22s, one line of transcript) had produced
no tool calls at all, and the event blamed an MCP server it had never once
called, so the operator went debugging a server that was fine.

The rule the split enforces is that **a reason states what was observed, never
what it implies**. The exact `cause` each one produces:

| `reason` | `cause` |
|---|---|
| `no_output` | `The agent run produced no tool calls — the run ended with no recorded activity` |
| `mcp_not_attempted` | `The agent made N tool call(s) but never attempted a GitLab MCP call — check that a GitLab MCP server is in the agent's mcp allowlist (Settings → Agents → <agentId>)` |
| `mcp_rejected` | the **first failed call's own result text**, trimmed and capped at 300 characters — e.g. `Error: MCP error -32603: GitLab API error: 401 Unauthorized {"error":"invalid_token"}` |

`mcp_not_attempted` names the agent the picker actually resolved to, not the
default, because the panel can point triage at any agent. `mcp_rejected` passes
the server's message through **uninterpreted**: later calls are usually the same
error repeated, so the first one is the one worth quoting, and a call whose
result is empty falls back to `the GitLab MCP call failed without an error
message` rather than an empty `cause`.

Note the last row: once a run has demonstrably touched GitLab, the dispatcher
stops judging it. A pipeline that went wrong after that point is the *skill's*
to report, by posting a `Failed` status label. The dispatcher's job is only to
make "nothing happened, and here is why" impossible to miss.

### A no-op resume is a SUCCESS, and nothing had to change for that

R7's commonest run writes nothing: the agent is woken by its own comment, sees
that the newest note is its own, and stops. If that were reported as a failure,
**every comment the agent has ever posted** would raise a spurious
`com.bos.gitlab.triage.failed`.

It falls out for free, because the table asks *how far the run got*, never
*whether it wrote*. A real no-op still READS GitLab — the token's identity, the
issue, its notes — so it produces successful `mcp_tool_call`s and lands on the
last row. Zero successful MCP calls still means what it always meant: the run
could not reach GitLab at all, not even to read.

The corollary is the constraint: the dispatcher **cannot** tell a deliberate
no-op from a run that read the issue and gave up, and must not try. Any check
of the form "a resume that posted nothing is suspicious" re-introduces the bug
this paragraph exists to prevent. `dispatch.test.ts` pins it by name ("a no-op
resume … is a SUCCESS").

Two things this deliberately is **not**:

- **not a pre-flight check.** An earlier design probed "is a GitLab-named MCP
  server reachable by this agent" *before* running. That encoded the agent's
  capability inside the handler, duplicated the gateway's own per-call
  enforcement, and broke on server naming. The capability boundary belongs where
  the user configures it: Settings → Agents → MCP.
- **not a guess.** `dispatch.test.ts` drives every branch with a `runSubAgent`
  stub that **resolves** — none of them throws — which is exactly why that test
  fails against a try/catch-only implementation. If you refactor this file,
  keep that test.

## 8b. R8 — the approval path: a branch bound MID-RUN

Two of the pipeline's stopping points are now **approval gates** rather than
endings. On the user's approval, the agent creates the issue's feature branch
and runs the spec-kit pipeline itself, headless, on that branch.

The whole mechanism turns on one fact, and it is worth stating before anything
else:

> **The active feature branch is read FRESH from the conversation file on every
> tool call.** `getConversationActiveFeatureBranch`
> (`src/lib/agent/conversations-server.ts`) is an *uncached*
> `vfs.readText(/Documents/Chats/<id>.json)`, and the `file_*` tools resolve it
> per call through `withFeatureScope({ conversationId })`. There is no
> run-scoped snapshot.

So a branch bound to a conversation **while the agent is already running on
it** is picked up by that run's *next* spec write and its `dev_delegate` — no
re-rooting, no second run. That is the seam self-heal uses (it binds *before*
the run, in `intake.ts`), applied mid-run.

**Why the AGENT binds it, and not the dispatcher.** The dispatcher decides
WHETHER the comment approves (§8c — an Approver's `/approve`), and with it what
the run may do; it does not decide WHAT to start. Which repository, which
project, what slug — and, for an ambiguous new app, the question to ask — are
the agent's to pass and `gitlab_start_feature`'s to resolve, mid-run. So the
dispatcher supplies the *conversation* and the *verdict*; the agent supplies the
*branch request*.

That split is why there are two new pieces:

- **`triage/pipeline.ts`** — the per-issue **ghost conversation**.
  `pipelineConversationId(projectId, iid)` → `c-gitlab-issue-<projectId>-<iid>`,
  seeded (idempotently) before every `noted` run. It is keyed on the **issue**,
  not the note or the run, because the issue is the unit of work: approval-1
  binds a branch, the agent's own reply comes back as a no-op resume, and
  approval-2 arrives later and must land on the *same* conversation. Its
  transcript is inert (`runLocalHeadless`'s `io.loadMessages` returns `[]`); it
  exists only to carry the branch.

  The seed uses `saveConversationMessages`, which replaces the transcript but
  **preserves the file's metadata** — so the `activeFeatureBranch` an approval
  bound survives every later re-seed. A seed that recreated the file would
  silently unbind the branch of an issue that demonstrably has one, and the next
  spec write would be refused for want of a branch. Pinned by
  `__tests__/pipeline.test.ts`.

- **`gitlab_start_feature`** (`src/lib/assistant/tools/server/gitlab-feature-branch.ts`)
  — the non-interactive counterpart to `dev_branch_request`. It takes the same
  **scope** — `{ slug, scope?, project?, itemId?, marketplaceId?, repositoryId? }`
  — decides it through the same `resolveBranchScope`, and starts the branch with
  the same `startFeatureBranch` (`src/lib/agent/start-feature-branch.ts`, 071), so
  every branch it cuts has a recorded scope and couples exactly what that scope
  says. It then binds it with `setConversationActiveFeatureBranch(ctx.conversationId, branch)`.
  Under the Supervisor a `bos/*` ref stays lazy — the first `dev_delegate` creates
  it — while a `prj/*` branch's workspace is provisioned at once. It is called
  only on an approval, so a feedback comment leaves nothing behind at all.

  **Which repository** is decided in this order (071, FR-050–FR-052):

  1. **The issue's own project.** When the dispatcher seeds the ghost conversation
     it records the issue's `{ host, projectPath }` on it (`recordIssueOrigin`,
     `triage/issue-origin.ts`) — from the payload's `path_with_namespace` and the
     host of its URL, server-side, never taken from the agent. The tool matches
     `https://<host>/<projectPath>` against every remote of the user's
     marketplaces and registered repositories (`ownerOfRemote`,
     `src/lib/specs/remote-owner.ts`, URLs normalised as Settings → Repositories
     does): one of the user's marketplaces → a `marketplace-item` branch in it; a
     registered repository → a `repository` branch. An argument that contradicts
     the issue (another `scope`, `marketplaceId` or `repositoryId`) is **refused**,
     never obeyed.
  2. **The agent's arguments**, when the issue's project is none of those (e.g.
     BrowserOS's own tracker): `scope` defaults to `marketplace-item` when
     `itemId`/`marketplaceId` is given, `repository` when `repositoryId` is, else
     `bos-core`. An existing `itemId` fixes the marketplace — the one it lives in.
  3. **What is left is a question.** A new app with several marketplaces and none
     named returns `{ ambiguous: { choices: [{ id, label }] }, question, nextStep }`
     and **creates nothing**. The skill (`seed/skills/gitlab-issue-triage/`) posts
     the question and the choices as a comment on the issue and ends the run; the
     reply comes back through `gitlab.issue.noted`, and the agent calls again with
     `marketplaceId`.

  What it returns says where to write the feature's artifacts — use it, never a
  guessed path:

  | Scope | Branch | `featurePath` |
  |---|---|---|
  | `bos-core` | `bos/<NNN>-<slug>` (NNN = next number in the `user-specs` project) | `/Specs/user-specs/<project>/<NNN-slug>` |
  | `repository` | `prj/<NNN>-<slug>` (numbered in that repository's spec project) | `/Projects/<repo>/<offset>/<project>/<NNN-slug>` |
  | `marketplace-item` | `bos/<slug>` — unnumbered: an item has no feature folders | `/Specs/item-<id>` (only when the item id is known) |

  `bos-core` and `repository` need `project`; the branch name is validated with
  `isValidFeatureBranch` before anything is bound.

  It is only in the gate of an APPROVED run (§8c): every other triage run is
  refused it by the run's tool ceiling, whatever the model calls.

  Three properties are load-bearing:

  - **It is a SERVER tool.** `dev_branch_request` is a frontend elicitation, and
    a headless run has no browser to answer the card with
    (`awaitFrontendResult` → `{kind:"timeout"}`). `headlessGate` keeps server
    tools only, so a frontend tool here would vanish exactly where R8 needs it.
  - **It is cycle-free.** It imports only pure/spec/conversation helpers. It must
    never import the integration's `dispatch.ts` or the sub-agent runner: both
    reach the tool registry, and the registry statically imports this file.
  - **It is idempotent per issue.** If the conversation already carries a
    branch, it returns that one — re-approval after a revision does not allocate
    a second number for one issue.

  The `NNN` max is taken over **every numbered directory** in the project, which
  is deliberately wider than `pipeline.ts`'s `nextFeatureId` (finished feature
  *leaves* only). The collision to survive here is a concurrently-approved issue
  whose spec.md has not landed yet — precisely a numbered directory with no leaf
  marker. Two approvals racing in the same project inside the same millisecond
  can still compute the same number (nothing is written at bind time, so there
  is nothing for the other to see); that is a recorded v1 limitation, mitigated
  by the single-active-pipeline reality, not silently assumed away.

**The two run shapes, and the one option that is load-bearing by its absence:**

| Trigger | Conversation | `contentOnly` |
|---|---|---|
| `gitlab.issue.opened` | none — genuinely headless | `true` |
| `gitlab.issue.noted` | `c-gitlab-issue-<projectId>-<iid>`, seeded first | **omitted** |

`contentOnly` is inert for the agent's own `local` run, but it **propagates** to
a nested `dev_delegate` → `runClaudeAgent`, where `contentOnly: true` takes the
standalone-content path and *refuses* a bos-core source edit. Approval-2
delegates real dev work, so the resume path must not express an opinion at all.
Passing `contentOnly: false` would be the same mistake spelled differently.

**The mockup is a file, not a surface.** `ui_preview_generate`/`ui_preview_patch`
are **frontend** tools driving a live A2UI surface in an open window, so
`headlessGate` strips them from every triage run. The mockup artifact is
therefore a `file_write` of `mockup.html` into the spec directory — which is the
artifact Build Studio renders anyway. The skill's `references/approve-spec.md`
says so explicitly, and `tests/agent/gitlab-triage-skill-references.test.ts`
fails if a reference ever names a `ui_preview_*` tool.

**The boundary widened by exactly one step, and not by two.** After an approval
the agent writes to a branch and may delegate an implementation. It still never
closes the issue, never opens an MR, and **never promotes or merges** — there is
no promote tool in its gate, and `Needs Review` now means *implementation
complete, preview healthy, promotion is yours*.

## 8c. Who approves, and what a run may do — decided in code

Every word a triage run reads — the issue in its task, every note it fetches
over MCP — was written by whoever can write on the GitLab project; on a public
project, anyone. The pipeline used to treat that as the user's voice: the
seeded agent held `run_command`, `memory_*`, `web_fetch`, the playwright MCP
server and `file_*` over the whole VFS on every run, and whether a comment
"approved" (unlocking `gitlab_start_feature` and `dev_delegate`, a BOS-source
edit) was the model's reading of any commenter's words. Three mechanisms
replace that, all in the dispatcher, all before the run starts:

| | Where | What |
|---|---|---|
| **Approval** | `triage/approval.ts` | A note approves iff its first line is `/approve` **and** its author (`user.username` of the verified delivery) is in `config.approvers`. A fixed command, not a words list: the code can tell it apart, and GitLab leaves it in an issue note (it is an MR-only quick action). |
| **Run ceiling** | `triage/run-tools.ts`, `runSubAgent({ toolPolicy })` | Every run's gate is the agent's allow-list ∩ `TRIAGE_RUN_TOOLS` (GitLab MCP + skills) — or ∩ `APPROVED_RUN_TOOLS` (the FR-024 pipeline: `file_*`, `speckit_script`, `gitlab_start_feature`, `dev_delegate`, the app tools) for an approved note. A tool outside it is neither offered nor executable (`isToolOffered`), whatever AGENT.md says or the model calls. A Claude Code agent cannot be narrowed, so a run with a ceiling refuses one (`run_error`). |
| **No self-approval** | `triageToolPolicy().refuse` | An `mcp_tool_call` whose arguments carry a line beginning `/approve` is refused. The agent's MCP token commonly acts as the user, an Approver — a run steered into commenting `/approve` would approve itself. |
| **Inherited by delegations** | `runAgentLoop`'s `toolPolicy` → `ToolContext.toolPolicy` → `runInnerLoop`; `delegateToAgent` | The loop enforces the policy and hands it to every tool; a local delegation's inner loop enforces it again (ceiling and veto), however deep. A Claude Code delegation (`dev_delegate`'s Developer) is refused while the dev harness carries MCP servers (`includeInDevHarness`) — their calls would bypass the veto. Claude Code's own shell remains its own; that is the implementation step an Approver approved. |

**Approvers** live in the integration's own service config
(`state.services.webhooks.config.approvers`), edited in the Workflow card and
saved with `triageAgentId` — deliberately NOT a Settings config namespace,
which the assistant's config tools can read and write: no agent may add an
Approver. The default is WRITTEN, never read from absence: connecting the
GitLab **git provider** (`/api/git-remotes/oauth/callback`) reads
`GET /api/v4/user` with the new token, stores the account
(`setProviderAccount`, shown as `connectedAs`), and sets `approvers` to it when
no list exists (`seedDefaultApprovers`). An absent or empty list approves
nothing.

The issue's and the note's text reach the task between `GITLAB_DATA_OPEN` /
`GITLAB_DATA_CLOSE` markers (`⟦gitlab-data⟧`), whose brackets are rewritten
inside the content so it cannot close the block, with the instruction that it
is data. That is defence in depth only; the ceiling is what holds when the
model follows the text anyway.

The seeded agent's own `tools` are `APPROVED_RUN_TOOLS` and its `mcp` only
`gitlab-mcp`; an installed copy loses the old grants once, through the
marker-guarded `revokeAgentTools` (`.gitlab-triage-tools-revoked`).

Pinned by `tests/integrations/gitlab-triage-approval.test.ts` (the real
dispatcher → runner → loop, with a model on a loopback stub that tries the
privileged calls), `tests/assistant/delegation-tool-policy.test.ts`,
`__tests__/untrusted-task.test.ts`,
`tests/agent/gitlab-issue-agent-tools.test.ts`, and the approver-default cases
of `tests/integrations/oauth-callback-pages.test.ts`.

## 9. The skill is guidance, not a mechanism

`seed/skills/gitlab-issue-triage/` is the pipeline: a `SKILL.md` router plus
per-stage `references/*.md` the agent opens with `skill_read_file`. Classify →
workflow → status labels → `Needs Review`, and — since R7 —
`references/notes.md`, which decides what a re-dispatch caused by a comment
should do. A skill is a prompt the model reads on demand
(`buildSkillsIndexBlock`), so be honest about what that buys:

**Nothing in code enforces it** — except what a run may DO, and whether a
comment approves (§8c), which are the dispatcher's. Not the "exactly one active status label"
invariant (FR-014), not the stage order, not the resume-from-existing-status
branch, not the Q2 boundary (never close the issue, never open an MR), and —
since R7 — not the self-termination on the agent's own note, nor "one reply per
dispatch". A misbehaving run can leave two status labels on an issue, and no
backstop will catch it. SC-003's "≥90%" is where that residual was budgeted.

The R7 additions are the sharpest of these, because ignoring them costs money
rather than tidiness — so it is worth being precise about the bound. A run that
answers its own note posts one extra comment and buys **one** more dispatch. It
cannot compound: each dispatch is exactly one run, and the run is told to reply
at most once. The failure mode is chatter that shows up in the issue, not a
runaway loop.

That is the accepted cost of making the pipeline user-editable, which is the
whole point of the R6 handling model: changing the workflow is a skill edit, not
a code change. It does mean SKILL.md should be treated as a specified artifact —
review changes to it the way you would review code.

The shared vocabulary (`labels.ts`) is imported by the panel and the tests, and
quoted by the skill and the docs, so those four cannot drift apart. It is
framework-free — the panel imports it from a client component.

## 10. Where things are

| Thing | Path |
|---|---|
| Manifest (`authless`, the one service, the picker's default agent id) | `src/lib/integrations/services/gitlab/manifest.ts` |
| Webhook verify/receive/projection + routing hooks | `…/gitlab/adapters/webhook.ts` |
| Routing-index write/revoke policy (shared) | `src/lib/integrations/webhooks/routing-index.ts` |
| `onSecretsRotated` hook + its caller | `src/lib/integrations/webhooks/{handler,manager}.ts` |
| Gateway webhook providers (header, service, receiver route) | `bastion/src/gateway-contract.cjs` (`WEBHOOK_PROVIDERS`) |
| Zero-method actions adapter | `…/gitlab/adapters/webhooks-adapter.ts` |
| Label vocabulary (work stages / gates / side states) | `…/gitlab/labels.ts` |
| Core handler | `…/gitlab/triage/handler.ts` (registered from `src/instrumentation.ts`) |
| Dispatcher + outcome analysis | `…/gitlab/triage/dispatch.ts` |
| Approval verdict (`/approve` from an Approver) | `…/gitlab/triage/approval.ts` |
| The run ceilings (triage / approved) | `…/gitlab/triage/run-tools.ts`; applied by `runSubAgent`'s `toolPolicy` |
| Default Approver (written at the GitLab git-provider connect) | `…/gitlab/approvers.ts`, `src/lib/gitops/gitlab-account.ts` |
| Per-issue ghost conversation (R8) | `…/gitlab/triage/pipeline.ts` |
| `gitlab_start_feature` (R8 branch bind) | `src/lib/assistant/tools/server/gitlab-feature-branch.ts`, registered in `src/lib/assistant/registry.ts` |
| Event-type mapping | `src/lib/events/legacy-mapping.ts` |
| Panel | `src/components/apps/settings/integrations/GitLab{DetailView,WorkflowSection,LabelsReference}.tsx` |
| Seeds | `seed/agents/gitlab-issue-agent/`, `seed/skills/gitlab-issue-triage/` (router + `references/`) |
| The re-entry decision (self-termination + approval-vs-feedback) | `seed/skills/gitlab-issue-triage/references/notes.md` |
| The two approval paths (R8) | `seed/skills/gitlab-issue-triage/references/approve-{spec,design}.md` |
| Unit tests | `…/gitlab/__tests__/` and `src/lib/assistant/tools/server/__tests__/` (both are extra `testDir`s in `playwright.unit.config.ts` — a directory the runner does not look in is a test that never runs) |
| E2E | `e2e/002-gitlab-integration.spec.ts` + `e2e/_fixtures/gitlab-mcp-stub.mjs` |
| Gateway tests | `tests/bastion/webhook-secret-header.test.ts`, `tests/bastion/proxy-webhook-secret-routing.test.ts` (the latter needs bastion's own deps) |
