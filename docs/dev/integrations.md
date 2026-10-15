# External Integrations (GSuite / Gmail — Phase 1)

BrowserOS integrations are a pluggable framework for connecting third-party
services (Gmail, Drive, Calendar, Telegram, …) to the OS and its assistant.
Every integration exposes:

- **Manifest** — id, name, OAuth config, one or more services (each with its own
  scope set and per-service config schema).
- **Adapter(s)** — server-only classes that implement the service's methods
  (Gmail `messages_list`, `messages_send`, …). Each method is scope-gated via
  the base adapter's `withScope`.
- **Assistant tools** — one assistant tool per adapter method, auto-
  registered by `IntegrationActions.tsx` and gated by the user's effective
  scope set.
- **Settings UI** — the Integrations tab in Settings (list → detail → per-
  service config) drives connect / disconnect / scope overrides.
- **Notifications** — adapters can emit `IntegrationEvent`s (e.g. Gmail's
  `pollOnce` → `new_email`), which the notifications store persists and the
  Topbar badge counts.

Phase 1 ships one integration (GSuite) with one service (Gmail) and 12 adapter
methods. This document is the smoke-test walkthrough and the recipe for adding
a new adapter method or service.

> **Receive-only integrations** — an integration that only *accepts* a webhook
> has no OAuth flow, no adapter methods and no credential, which the shape above
> does not anticipate. `gitlab` is the worked example (the `authless` manifest
> flag, the `mintSecret` opt-out on enable, a zero-method adapter that exists
> only to declare `capabilities.webhook`): see
> [GitLab webhook → triage](integrations/gitlab-triage.md).
>
> **A webhook handler must also make its deliveries ROUTABLE.** A delivery is
> an unauthenticated inbound POST, so on a Bastion-fronted deployment the
> gateway can only route it by `sha256(<provider secret header>)` against the
> credentials index. Any handler whose provider **echoes** its secret registers
> that hash through `syncRoutingSecrets`
> (`src/lib/integrations/webhooks/routing-index.ts`) on enable **and on
> `onSecretsRotated`** — the latter is not optional for a manually registered
> webhook, whose first token is minted by the rotate action, after `onEnable`
> has run — and revokes it on disable/delete. Skipping this produces a 401 the
> handler's own `verify()` never sees. Handlers whose provider *signs* instead
> (Gmail) must not register anything.

## Directory layout

```
src/lib/integrations/
├── types.ts                       # framework-free public shapes
├── errors.ts                      # IntegrationError hierarchy
├── registry.ts                    # register/lookup manifests
├── paths.ts                       # data/integrations/... locations
├── index.ts                       # public entry, side-effect registers services
├── secrets/                       # AES-256 SecretsStore (server-only)
├── oauth/                         # PKCE OAuth manager (server-only)
├── state/                         # per-integration state.json store (server-only)
├── adapters/base.ts               # ServiceAdapter (withScope, authedFetch)
├── actions/
│   ├── types.ts                   # AdapterMethodMeta (framework-free)
│   ├── dispatcher.ts              # actionNameFor + invokeAdapterMethod (client)
│   └── adapter-registry.ts        # server-side (integrationId, serviceId) → adapter
├── notifications/store.ts         # append-only inbox + badge counter
└── services/gsuite/
    ├── manifest.ts                # GSUITE_MANIFEST + GMAIL_SCOPES
    ├── client.ts                  # gsuiteFetch (retry + 401 refresh)
    ├── client-secrets.ts          # client_secrets.json normaliser
    └── adapters/
        ├── gmail-methods.ts       # framework-free method descriptors
        └── gmail.ts               # GmailAdapter + GMAIL_METHODS (server-only)

src/app/api/integrations/
├── route.ts                              # GET list
├── [id]/
│   ├── route.ts                          # GET/PATCH one integration
│   ├── client-secret/route.ts            # upload client_secrets.json
│   ├── disconnect/route.ts               # POST clear tokens
│   └── services/[serviceId]/
│       ├── invoke/route.ts               # POST call adapter method
│       └── poll/route.ts                 # POST trigger pollOnce
├── oauth/{start,callback}/route.ts
├── notifications/route.ts                # GET items / POST mark-all-read
└── gsuite/whoami/route.ts

src/components/apps/settings/integrations/   # UI (list, detail, config views)
src/lib/assistant/registry.ts               # assistant tool registration
src/components/desktop/IntegrationsBadge.tsx # Topbar unread badge
```

## End-to-end walkthrough (smoke test)

Prereqs: a Google Cloud OAuth 2.0 Web application client with
`http://localhost:3000/api/integrations/oauth/callback` in Authorised redirect
URIs, and its `client_secrets.json` downloaded.

1. `npm run dev`, open BrowserOS.
2. Settings → **Integrations** → **GSuite** → **Upload client_secrets.json**.
3. Click **Connect** → Google consent screen → grant Gmail scopes (readonly,
   modify, send). You should return to BrowserOS with the integration marked
   *Connected* and the granted scopes listed.
4. Optionally disable one scope (e.g. `gmail.send`) with the per-scope toggle.
   The corresponding assistant action (`gmail_messages_send`) becomes
   unavailable — the LLM will not see it.
5. Ask the assistant "list my unread emails from this week". It should call
   `gmail_messages_list` (or `gmail_messages_search`) with an
   appropriate query and summarise the results.
5b. Ask "save the PDF attachment on that message to my Documents". The model
   calls `gmail_messages_get({ id, format: 'full' })` to discover the
   attachment part, then `gmail_messages_download_attachment({ messageId,
   attachmentId })`. The adapter writes the attachment to
   `/Documents/Emails/<filename>` in the VFS (using a `-<msgId8>` suffix on
   name collisions) and returns `{ path, size, mimeType }`. Attachments
   larger than **50 MB** come back as `{ error: "too_large", size, maxBytes }`
   so the LLM can decide what to do.
6. Trigger a manual poll: `POST /api/integrations/gsuite/services/gmail/poll`
   (or the assistant will do this once the scheduler ships). New messages are
   emitted as `new_email` events into the notification inbox.
7. Verify the Topbar bell shows a badge with the unread count. Click it →
   badge clears.
8. Disconnect from Settings → Integrations → GSuite → **Disconnect**. State
   flips to *Not connected*, tokens are wiped from the SecretsStore, per-
   service config is preserved.

## Polling (the scheduler daemon)

Adapter polling is driven by `src/lib/integrations/scheduler/daemon.ts`: one
15s tick, and on each tick every enabled + connected `(integrationId, serviceId)`
pair whose interval/backoff window has elapsed gets one `runJobOnce()`.

Two things about its lifecycle are easy to get wrong, so they are stated here:

1. **It is started at boot**, from `register()` in `src/instrumentation.ts` — not
   by the settings page. It used to be lazy-started by the first
   `GET /api/integrations`, which meant a restart delivered no email events at
   all until somebody opened Settings → Integrations (GitLab #56).
2. **Exactly one process ticks.** `ensureSchedulerStarted()` is an *election* for
   the container-wide `integrations-poll` lock; only the winner runs the
   interval. Every server process runs the boot hook, and this daemon's
   eligibility map is per-process while its `lastSync` update is a non-atomic
   read-then-write — two tickers would emit every email event twice.

The `/api/integrations*` routes still call `ensureSchedulerStarted()`; on a
non-owner it is a no-op, and it remains the fallback that starts the daemon if
the owner died. See
[scheduler concurrency](automation/scheduler-concurrency.md#a-second-elected-daemon-integrations-polling-003-poll-daemon-boot).

## Error contract

Every adapter call returns `{ result }` on 200 and `{ error: { code, message,
scope?, integrationId? } }` on error. `code` is one of:

| code            | HTTP | Meaning                                                               |
| ---             | ---  | ---                                                                    |
| `scope_disabled`| 403  | Scope not granted or user-disabled. Ask user to re-enable in Settings. |
| `auth_failed`   | 401  | Integration not connected / token refresh failed. Ask user to reconnect.|
| `config_invalid`| 400  | `client_secrets.json` missing/malformed. Ask user to re-upload.        |
| `unknown_method`| 404  | Bug — method name doesn't exist on the adapter.                        |
| `no_adapter`    | 404  | Bug — no adapter registered for (integration, service).                |
| `internal`      | 500  | Unclassified adapter error. `message` has the provider's response.     |

The assistant's CORE_POLICY tells it to *stop retrying* on the first three and
explain to the user what needs to happen.

## Naming conventions

- Integration ids and service ids are lowercase, stable identifiers
  (`gsuite`, `gmail`, `drive`).
- Full OAuth scope URLs are the CANONICAL scope id (what the server receives).
  Shortnames (`gmail.readonly`) are for logs and UI only.
- Assistant action names follow `<serviceId>_<object>_<verb>` in snake_case
  (e.g. `gmail_messages_list`, `drive_files_list`, `calendar_events_create`).
  The integration id (`gsuite`) is intentionally NOT part of the action name —
  service ids are already unique across BOS's registered integrations. The
  `<object>_<verb>` tail is the adapter method's descriptor id (see the
  `GmailMethodName` / `DriveMethodName` / `CalendarMethodName` /
  `ContactsMethodName` unions).

## Adding a new adapter method

1. Add the method to the service's adapter (`services/<id>/adapters/<svc>.ts`).
   Wrap every provider call in `this.withScope(FULL_SCOPE_URL, async () => ...)`.
2. Add a descriptor to the framework-free descriptor list (e.g.
   `gmail-methods.ts`) with the new tool id as `method` (snake_case,
   `<object>_<verb>`). Extend the matching `*MethodName` union.
3. Add an invoker to the server-side `*_INVOKERS` map in the adapter file
   (keyed by the same snake_case tool id).
4. Add a capability id (`<serviceId>_<object>_<verb>`) to the per-service
   group in `capabilities-registry.ts`.
5. `npx tsc --noEmit`. The client dispatcher and server invoke route will
   pick the method up automatically.

## Adding a new service (same integration)

1. Add a `ServiceDefinition` to the integration's manifest (`manifest.ts`).
2. Create a new adapter under `services/<id>/adapters/<svc>.ts` — extend
   `ServiceAdapter` and declare its own `<SVC>_METHODS`.
3. Call `registerAdapter(integrationId, serviceId, { createAdapter, methods })`
   at the bottom of the adapter file (side-effect registration). Also add a
   side-effect import for the new adapter file to
   `actions/adapter-registry.ts` so it loads whenever the registry does.
4. Add per-method capability ids to the Integrations group.
5. Add matching per-method wiring to `IntegrationActions.tsx` (a new
   descriptor list + hook the descriptors into `GsuiteMethodAction` /
   the analogous cross-service action component).

## Drive smoke test (Phase 3)

Prereqs: an existing GSuite connection with Gmail scopes granted, plus at
least one file in the connected Google Drive.

1. Settings → **Integrations** → **GSuite** → **Drive** — the service now
   appears in the drill-down under GSuite. The Drive service page renders
   `DriveConfigSection` (an in-page explainer for `drive.readonly` vs
   `drive.file`) above the scope toggles.
2. If Drive scopes are not yet granted, use the "Reauthorize with Drive"
   flow (delta-scope OAuth via `useReconnectWithScopes`) — Google merges the
   new scopes with existing grants via `include_granted_scopes=true`. You do
   NOT need to re-consent to Gmail scopes.
3. From an assistant chat, ask "list my most recent Drive files" — the LLM
   should call `drive_files_list` and return a JSON summary.
4. Ask "download the file named X" → the model calls
   `drive_files_download({ id, maxBytes })`. Files under **256 KB**
   (default cap) return `{ contentType, base64, size }`; larger files return
   `{ error: "too_large", size, maxBytes }` so the LLM can offer an
   alternative (e.g., using `drive_files_export` for Google-native docs, or
   telling the user the file is too large).
5. For a Google Doc / Sheet / Slide, ask "export … as PDF" — the model calls
   `drive_files_export({ id, mimeType: 'application/pdf' })` and gets the
   same base64 result shape.
6. Toggle `drive.readonly` **off** in Settings → the seven `drive_*` actions
   become unavailable within one render cycle (verified via the assistant's
   tool list refresh — the model no longer sees them). Toggle back on and
   they return.

Calendar and Contacts appear as sub-services under GSuite but their
adapters are Phase 3 stubs — any invocation throws
`IntegrationConfigError("service_not_yet_implemented")` and no capability
ids are registered for them yet.

## Telegram (bot + user)

The Telegram integration ships two independent services and each takes a
non-OAuth code path so the framework's shared connect/disconnect surface is
partially bypassed:

| Service | Auth | Connect route                                                             | Disconnect route                                           |
|---------|------|----------------------------------------------------------------------------|-------------------------------------------------------------|
| `bot`   | BotFather token | `POST /api/integrations/telegram/bot/connect`                          | `POST /api/integrations/telegram/bot/disconnect`           |
| `user`  | MTProto (gramjs) | `POST /api/integrations/telegram/user/credentials`, `.../user/login/start`, `.../user/login/verify` | `POST /api/integrations/telegram/user/disconnect` |

`state.oauthMeta.granted_scopes` is set to the full bot-scope set on bot
connect, and the user-scope set on user connect — the framework's generic
`withScope` gates every adapter method by looking at this list, so mixing
services in one integration works without any framework changes.

### Bot service — module map

- `manifest.ts` — `TELEGRAM_MANIFEST`, `TELEGRAM_BOT_SCOPES`, `TELEGRAM_USER_SCOPES`.
- `client.ts` — `telegramFetch` (JSON) / `telegramFetchMultipart` (uploads) with
  retry + rate-limit handling.
- `auth.ts` — bot token lifecycle **and** MTProto login flow (see below).
- `queue.ts` — persistent offline send queue (exponential backoff, per-entry
  attempt counter).
- `poller.ts` — `flushQueueOnce()` opportunistically drains the queue on every
  scheduler tick.
- `adapters/bot.ts` — `TelegramBotAdapter` + `TELEGRAM_BOT_METHODS`
  (`messages_send`, `chats_pin_message`, `bot_answer_callback`, `agent_route_message`, …).
- `adapters/bot-webhook.ts` — Telegram-specific `WebhookHandler`. Verifies the
  `X-Telegram-Bot-Api-Secret-Token` header, translates the raw Update into an
  `IntegrationEvent`, calls `setWebhook`/`deleteWebhook` on enable/disable, and
  keeps the Bastion routing index in step via `syncRoutingSecrets`.
- `agent-router.ts` + `context-cache.ts` — auto-reply pipeline (see §Telegram agent routing).

### User service — module map (MTProto via gramjs)

- `mtproto-client.ts` — the *only* module that imports `telegram` / `telegram/sessions`.
  Exposes `createClient()` / `withClient()` (short-lived connections that always
  disconnect in `finally`), plus SecretsStore helpers for `api_id` / `api_hash` /
  `session`. A missing gramjs install throws
  `IntegrationConfigError("config_invalid")` so route handlers can surface a
  friendly "run `npm install`" message.
- `auth.ts` — MTProto section: `readUserStatus`, `setUserCredentials`,
  `startUserLogin` (`sendCode`), `verifyUserCode` (`signInUser`, handles 2FA
  via `two_factor_required` sentinel), `disconnectUser`.
  `PENDING` map (in `mtproto-client.ts`) holds the `phoneCodeHash` +
  in-progress `StringSession` between "start" and "verify".
- `search-index.ts` — flexsearch full-text index over messages.
  `indexMessages(msgs[])`, `searchMessages(query, filters)`, `removeChat(id)`.
  Persists both the raw store (`messages.json`, 20k / chat cap) and the index
  cache (rebuilt from the store on first use, so a flexsearch upgrade doesn't
  strand data).
- `user-cache.ts` — TTL-cached contact and dialog lists (30 min default).
  `updateCachedChat(id, patch)` is the fast-path used after mute/archive/pin
  so the UI reflects the state before the next full refresh.
- `chat-management.ts` — `setMuteState`, `setArchiveState`, `setPinState`. Each
  wraps a gramjs `client.invoke(new Api.X(...))` call and mirrors the change
  into the chat cache.
- `notification-handler.ts` — the ONE place mute is enforced.
  `dispatchTelegramEvent(ev)` / `filterMutedEvents(events)` reads the muted
  flag from the chat cache and drops events for muted chats. Both the bot
  pollOnce and the bot-webhook receive() route their output through
  `filterMutedEvents`; user-service updates (when a realtime listener lands)
  will use the same helper.
- `adapters/user.ts` — `TelegramUserAdapter` + `TELEGRAM_USER_METHODS`
  (`user_send_message`, `user_list_contacts`, `user_list_chats`,
  `user_get_chat_history`, `user_search_messages`, `user_{mute,unmute,archive,unarchive,pin,unpin}_chat`).
  Every method: guards via `withScope(TELEGRAM_USER_SCOPES.*)` → runs inside
  `withClient(...)` → normalises gramjs wire objects (BigInt ids, TL class
  tags) into plain JSON before returning.

### Dependencies

`package.json` declares two runtime deps beyond the framework baseline:

- `telegram` — gramjs MTProto client. Pure-JS with optional native crypto; we
  don't require the optional native module.
- `flexsearch` — pure-JS full-text index. Chosen over `better-sqlite3` to
  avoid the native compile step; if you need heavier query features, swap it
  out inside `search-index.ts` — the `IndexedMessage` shape stays.

Both are loaded via dynamic `import()` in `mtproto-client.ts` / `search-index.ts`
so a missing dep produces a controlled `IntegrationConfigError` instead of an
uncaught module-not-found.

### Local data layout

```
data/integrations/telegram/
├── queue.json        # bot offline send queue
├── contacts.json     # user-service contact cache (TTL 30 min)
├── chats.json        # user-service dialog cache (TTL 30 min)
├── messages.json     # raw messages fetched via getChatHistory (20k/chat cap)
├── index.json        # (reserved) flexsearch persistence
└── context/<botId>/<chatId>.json   # bot agent rolling turns
```

Secrets live in the shared `data/integrations/secrets.json`, encrypted:
`telegram:bot_token`, `telegram:user_api_id`, `telegram:user_api_hash`,
`telegram:user_session`.

### UI components

- `src/components/apps/settings/integrations/TelegramDetailView.tsx` — top-level
  Telegram detail view (composes `TelegramBotAuthSection` + services list).
- `src/components/apps/settings/integrations/TelegramBotAuthSection.tsx` — bot
  token connect / disconnect card.
- `src/components/apps/settings/integrations/TelegramBotAgentConfig.tsx` —
  agent auto-reply configuration.
- `src/components/apps/settings/integrations/TelegramQueueSection.tsx` — offline
  send queue viewer + flush controls.
- `src/components/settings/TelegramWebhookConfig.tsx` — Telegram-flavoured
  webhook config (secret_token, allowed_updates checkboxes).
- `src/components/integrations/TelegramInlineKeyboard.tsx` — presentational
  component that renders a Bot API `reply_markup.inline_keyboard` as clickable
  buttons; caller supplies `onCallback(data, text)` to relay to
  `bot_answer_callback`.

### Examples

**Bot: send a message from a skill**

```ts
// Skill code calls the assistant with a specific action.
await invokeAdapterMethod("telegram", "bot", "messages_send", {
  chatId: "@ops_team",
  text: "Deploy is green ✅",
});
```

**User: read the latest 100 messages from Alice and search them**

```ts
await invokeAdapterMethod("telegram", "user", "user_get_chat_history", {
  chatId: "@alice",
  limit: 100,
});
const results = await invokeAdapterMethod("telegram", "user", "user_search_messages", {
  query: "budget review",
  chatId: "@alice",
});
// results.results is IndexedMessage[] sorted newest-first.
```

**User: mute a noisy group for two hours**

```ts
await invokeAdapterMethod("telegram", "user", "user_mute_chat", {
  chatId: "-1001234567890",
  hours: 2,
});
```

## Telegram agent routing

The Telegram bot service can auto-reply to inbound chats through a BOS
sub-agent — a small extra layer on top of the standard notifications/adapter
flow.

**Wiring**:

```
Telegram update  ──▶  pollOnce / webhook.receive
                            │        │
                            │        └──▶ agent-router.routeUpdate(update)
                            │                    │
                            │                    ├─ readState → agentConfig
                            │                    ├─ context-cache: append user turn
                            │                    ├─ runSubAgent(agent, task)
                            │                    ├─ sendMessage (via telegramFetch)
                            │                    └─ context-cache: append assistant turn
                            │
                            └──▶ IntegrationEvent  ──▶ notifications inbox
```

The router lives at `src/lib/integrations/services/telegram/agent-router.ts`
and the per-chat rolling context at `context-cache.ts` (JSON files at
`data/integrations/telegram/context/<botId>/<chatId>.json`, capped at 20
turns per chat and 100 chats per bot with LRU eviction).

**Configuration** — the bot service's `config.agentConfig` object:

| Field             | Type                        | Default        | Meaning                                                                                         |
|-------------------|-----------------------------|----------------|-------------------------------------------------------------------------------------------------|
| `enabled`         | boolean                     | `false`        | Master switch. When off, routing is skipped entirely.                                            |
| `agentId`         | string                      | `""`           | Sub-agent folder id under `data/agents/`. Must exist in the sub-agent store.                     |
| `mode`            | `"auto_reply" \| "manual"`  | `"auto_reply"` | Only `auto_reply` posts back automatically; `manual` is a no-op reserved for future review UI.   |
| `contextDepth`    | number                      | `10`           | Prior turns injected into each prompt. Clamped to `[1, 50]`.                                     |
| `fallbackMessage` | string                      | `""`           | Sent verbatim on router error (agent missing / crashed). Empty means stay silent.                |

Edit via **Settings → Integrations → Telegram → Agent auto-reply** (the
`TelegramBotAgentConfig` component). The section renders only after the bot
is connected.

**Programmatic entry point** — `agent_route_message` is registered as an
adapter action (parameters: `chatId`, `text`, optional `agentId`,
`contextDepth`), so the assistant can drive the router directly for testing
or for one-off routed messages. Reply is posted back to the chat and both
turns are recorded in the context store.

**Failure modes** — `routeUpdate` never throws. Configuration errors, agent
lookup misses, and sub-agent crashes are logged under the
`integrations.telegram.agent-router` component; if `fallbackMessage` is set,
it is posted as the visible reply.

## Acceptance criteria (Phase 1 Definition of Done)

- ✅ Every secret and every Google API call happens on the server.
- ✅ Tokens live only in the SecretsStore (AES-256, key file chmod 600).
- ✅ Per-integration state.json is atomically written with a per-integration
  mutex.
- ✅ Every Gmail adapter method is exposed as an assistant tool, gated by
  the effective-scope set on BOTH client (`available`) and server
  (`withScope` in the invoke route).
- ✅ Scope overrides in Settings live-update the assistant's available
  actions (via `useIntegrationsEffectiveScopes`).
- ✅ Disconnect wipes tokens and preserves per-service config.
- ✅ Manual poll trigger writes to the notification inbox and bumps the
  Topbar badge.
- ✅ Zero edits to `package.json` / lockfiles / build config.
- ✅ `npx tsc --noEmit` passes.
