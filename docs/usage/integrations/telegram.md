# Telegram

The **Telegram integration** connects BrowserOS to a Telegram **bot** so the
assistant can send messages, share files, and react to updates from your chats
without leaving the OS. Ask *"post the meeting notes to the #ops group"* or
*"reply to Alice's last message with a thumbs-up"* and the assistant routes
the call through your bot.

You are in control of what BOS can see: the integration is **off** until you
paste a bot token, and every category of Bot API surface (read / send / manage)
is individually revocable from Settings.

---

## Overview

Once connected, Telegram exposes two independent services the assistant can call:

| Service                    | What the assistant can do                                                                                             | Auth                                       |
|----------------------------|----------------------------------------------------------------------------------------------------------------------|--------------------------------------------|
| **Bot**                    | Send text / photos / documents, reply, forward, edit, delete, pin, answer callback queries, set command menu, fetch updates. | @BotFather token                           |
| **User account (MTProto)** | Send as yourself, list contacts, list chats, fetch chat history, full-text search local index, mute / archive / pin. | `api_id` + `api_hash` (from my.telegram.org) + phone code |

On top of the on-demand tools, the bot can also **push** into BOS:

- **Polling** — a background scheduler asks Telegram for new updates on an
  interval (default every 30 s) and drops each new message / callback into
  the **Notifications** inbox.
- **Webhooks** — Telegram POSTs updates to BOS the instant they happen. Faster
  than polling, but requires a publicly reachable HTTPS URL.

Both mechanisms produce the exact same `telegram_message` / `telegram_callback_query`
events, so downstream consumers (Dock badge, notification agent, custom skills)
don't care which mode is active.

---

## Prerequisites

To connect Telegram you need one thing:

1. A **bot token** from [@BotFather](https://t.me/BotFather).
   - Send `/newbot` and follow the prompts, or `/mybots → API Token` for an
     existing bot.
   - Tokens look like `123456789:AAExxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`.
2. The bot must be **added to any chat** you want it to post in (Telegram
   requires this — a bot can't message a chat it isn't a member of). For DMs,
   the recipient must start a conversation with the bot first.

Optional but recommended:

- To **pin messages** or **delete** other people's messages, the bot must be a
  **chat admin** with the corresponding privilege.
- To **use webhooks**, BOS must be reachable at an HTTPS URL Telegram can
  POST to. Set `NEXT_PUBLIC_APP_ORIGIN=https://your.domain` in your `.env`
  before enabling webhooks.

---

## Connect

1. Open **Settings → Integrations → Telegram**.
2. Paste your bot token into the **Bot token** field and click **Connect**.
   BOS calls `getMe` to validate the token and stores it encrypted in the
   SecretsStore.
3. You should see **Connected as @your-bot-name**. Click into the **Bot**
   service to configure polling, webhooks, and the offline queue.

The token is stored under `data/integrations/secrets.json` (AES-256-GCM,
key at `data/.integrations-key`). It never leaves BOS.

To disconnect, click **Disconnect** on the auth card — the token is deleted,
`connected` flips to false, but your poll / webhook / parse-mode settings are
preserved so reconnecting picks up where you left off.

---

## Scopes

Bots don't have OAuth scopes. BOS invents three permission categories that
gate adapter methods internally so you can disable subsets from the UI:

| Scope                  | Methods gated                                                                                          |
|------------------------|---------------------------------------------------------------------------------------------------------|
| `telegram:bot.read`    | `bot_get_me`, `chats_get`, `updates_get`                                                                |
| `telegram:bot.send`    | `messages_send`, `messages_send_photo`, `messages_send_document`, `messages_reply`, `messages_forward`, `messages_edit`, `bot_answer_callback` |
| `telegram:bot.manage`  | `messages_delete`, `chats_pin_message`, `chats_unpin_message`, `bot_set_commands`                       |

Toggling a scope off from **Settings → Integrations → Telegram → Bot → Scopes**
takes effect immediately — the LLM stops seeing the disabled actions in its
tool list.

---

## Polling vs. Webhooks

Only one delivery mechanism can be active at a time. Telegram itself enforces
this — `setWebhook` disables `getUpdates`, and vice-versa.

### Polling (default)

- Enabled by default with a 30-second interval.
- Tunable from **Bot → Polling** (30 s – 30 min).
- Reads the persistent `updateOffset` from state so restarts don't replay
  old updates.
- On failure, exponential backoff (starting at the poll interval, doubling
  up to 30 min) — the failure count and last error appear inline.

### Webhooks

- **Only enable if BOS is reachable at a public HTTPS URL** (Telegram refuses
  plain HTTP or private IPs).
- Toggle from **Bot → Webhook → Enable**. BOS calls `setWebhook` with:
  - `url = ${NEXT_PUBLIC_APP_ORIGIN}/api/integrations/webhooks/telegram/bot`
  - `secret_token` — your own `secretToken` from the webhook config if you set
    one, otherwise a secret BOS generates. Telegram sends it back in the
    `X-Telegram-Bot-Api-Secret-Token` header and the receiver refuses any
    delivery without a match. A webhook with no secret at all (one enabled by
    an old version) refuses **every** delivery until you **Rotate secret** or
    disable and re-enable it.
  - `allowed_updates` (optional): comma-separated list from the
    [Update spec](https://core.telegram.org/bots/api#update). Empty means
    default (skips `channel_post`, `edited_channel_post`, and a few others).
- If Telegram accepts the call but **refuses the registration** (unreachable
  URL, bad certificate, …), enabling fails with the provider's own error
  description (fetched via `getWebhookInfo`) instead of silently pretending
  the webhook is live.
- **Rotate secret** gives the webhook a new secret: BOS registers it with
  Telegram straight away (`setWebhook` again), so deliveries keep arriving.
  Deliveries still carrying the previous secret are accepted for one hour after
  the rotation, then refused. If you typed your own `secretToken`, that stays
  the one Telegram uses.
- Disable to switch back to polling — BOS calls `deleteWebhook` and the
  scheduler picks up updates again on the next tick.

---

## Offline queue

Sends that fail with a **transient** error (network down, Telegram 5xx after
retries) are automatically queued to disk under
`data/integrations/telegram/queue.json` and retried on the next poll tick
with exponential backoff (6 s → 25 min, up to 8 attempts).

- **Permanent** errors (Telegram 4xx: invalid chat id, banned by user,
  malformed markdown) are surfaced immediately and **not** queued.
- Multipart uploads (`sendPhoto` / `sendDocument` with a `path`) are
  never queued — the file might not exist by retry time.
- The **Offline queue** section on the Bot service page shows every pending
  entry with its method, attempts, next retry, and last error. Buttons:
  **Flush now** (drain immediately), **Clear all** (discard), **×** per row
  (remove one).

---

## Rate limits

Telegram's Bot API caps individual bots at ~30 messages/second and returns
`429 Too Many Requests` with a `retry_after` when you exceed the limit. BOS
respects this transparently:

- A **per-token wait window** is tracked in memory. When Telegram tells us
  `retry_after: N`, subsequent sends block until the window elapses.
- The rate limiter is **reactive** — BOS doesn't proactively throttle. If
  your workload bursts hard enough to trip the limit, backoff kicks in
  automatically.

---

## Formatting

Text methods (`messages_send`, `messages_edit`, `messages_reply`) accept a
`parseMode` argument:

- `MarkdownV2` (default) — Telegram's variant of markdown.
  See [formatting reference](https://core.telegram.org/bots/api#markdownv2-style).
- `HTML` — subset of HTML tags Telegram supports.
- `""` (empty) — plain text, no parsing.

The default is configurable at **Bot → Default parse mode** if MarkdownV2 is
awkward for your use case.

⚠ **MarkdownV2 requires escaping** many characters (`_ * [ ] ( ) ~ ` >   # + - = | { } . !`).
If Telegram rejects a message with `Bad Request: can't parse entities`, either
switch to `HTML` or set `parseMode: ""` for that call.

---

## Assistant workflow

Once connected, the assistant sees Bot API actions with descriptions like
*"Send a text message to a Telegram chat"*. Ask naturally:

- *"Send a summary of today's meeting to @team_ops."*
- *"Reply to Alice's last message with 'on it 👍'."*
- *"Post the file at /Documents/report.pdf to the #ops chat with the caption 'Q3 report'."*
- *"What's the latest message from @support_bot? Summarize it in one line."*

Behind the scenes each request maps to one of the `bot_get_me` /
`messages_send*` / `chats_*` adapter methods; scope + rate-limit + queue
handling is invisible to the LLM.

**Sending files.** A photo or document is sent by a public `url`, a Telegram
`fileId`, or a `path` in **your BrowserOS files** (the paths the Files app
shows, such as `/Documents/report.pdf`). Nothing outside them can be sent: a
path that does not start with `/` is refused, and a link inside your files
that points elsewhere on the server is not followed.

---

## Agent auto-reply

Instead of manually watching the Notifications inbox for every incoming
Telegram message, the bot can hand each new chat off to a BOS **sub-agent**
and post the agent's reply back to the same chat automatically.

Once the bot is connected, an **Agent auto-reply** card appears in
**Settings → Integrations → Telegram** with these controls:

| Control              | What it does                                                                                              |
|----------------------|-----------------------------------------------------------------------------------------------------------|
| **Enable agent routing** | Master switch. Off by default — incoming messages only flow into Notifications.                       |
| **Sub-agent**            | Which sub-agent answers. The dropdown lists your local agents from Settings → Agents; Claude Code agents are not offered (see below). |
| **Mode**                 | *Auto-reply* posts the response automatically. *Manual* keeps the switch on but suppresses replies.   |
| **Context depth**        | How many prior turns to include when the agent formulates a reply (1–50; default 10).                 |
| **Fallback message**     | Optional. Sent verbatim if the agent errors. Leave blank to stay silent on errors.                    |
| **Telegram user ids**    | Who may use the agent. Only messages from these people are answered.                                  |
| **Chat ids**             | Groups or channels in which **everyone** who can post is answered.                                    |

### Who the agent answers

Anyone who finds your bot's @username can message it, so the agent answers
**only the people you list**. With both lists empty, it answers **nobody** —
that is the starting point, not an error.

To add yourself:

1. Turn on **Enable agent routing**, pick an agent, and **Save**.
2. Send your bot any message from Telegram. It is not answered.
3. Back in the card, your name, @username and **user id** now appear under
   **Recently refused**. Click **Allow** next to it, then **Save**.

You can also type ids directly (comma-separated). Ids are numbers — a
@username is not accepted, because it can be renamed and later claimed by
someone else. Group and channel ids are negative (e.g. `-1001234567890`).

A message from anyone else:

- runs no agent and gets **no reply** — not even the fallback message;
- still appears in **Notifications**, like every other update;
- adds its sender (id, name and @username — never the message) to the
  **Recently refused** list, which keeps the last ten, and to the server log.

> **Upgrading from an earlier version?** Auto-reply used to answer everyone.
> It now answers nobody until you list your own id — so if your bot was
> replying before, it stops until you follow the three steps above.

**Claude Code agents are never run from Telegram.** They edit BrowserOS's own
source, and a chat message is not a development request anyone reviewed. They
are left out of the dropdown; one configured before this rule is shown as not
allowed, and messages are not routed to it (the fallback message, if set, is
sent instead). The same applies to `agent_route_message`.

Behaviour notes:

- Only fresh **text messages** and **channel posts** are routed. Edits,
  callback queries, and non-text updates are ignored (they still show up in
  Notifications).
- Each chat has its own **rolling context** capped at the last 20 turns. Old
  chats are LRU-evicted once a bot exceeds 100 tracked chats.
- Replies are sent with `parse_mode: MarkdownV2`. The agent is instructed to
  format with Telegram's MarkdownV2 syntax (`*bold*`, `_italic_`,
  `~strikethrough~`, `` `code` ``, `[links](url)`), and BOS sanitizes the text
  server-side before sending: well-formed formatting spans are preserved so
  they render, while every reserved character outside them (and any malformed
  markdown, like an unpaired `*`) is backslash-escaped — so a reply is never
  rejected by Telegram over stray punctuation like `-` or `.`.
- The **Notifications inbox** still fires — nothing else in BOS changes just
  because routing is on. You can watch the exchange in real time or scroll
  back later.
- A missing agent (deleted after configuration) triggers the fallback message
  and a warning in the server log; routing stays on, so re-selecting an agent
  is enough to restore replies.

**When to prefer polling vs. webhook for auto-reply**: identical behaviour.
Both paths call the same router, so use whichever transport suits your
deployment.

---

## Troubleshooting

**"Bot token doesn't match the expected @BotFather format"**
The token must look like `<numeric-id>:<35+ alphanumeric chars>`. Copy it
directly from BotFather — no extra whitespace.

**"Auth failed: 401 Unauthorized"**
Token was revoked or regenerated. Click **Disconnect** and paste the new token.

**"Bad Request: chat not found"**
The bot isn't a member of that chat. Add it, or (for DMs) ask the user to
`/start` the bot first.

**Webhook enabled but no updates arrive**
Check that:

1. `NEXT_PUBLIC_APP_ORIGIN` is set to your **public HTTPS** URL.
2. The receiver at `/api/integrations/webhooks/telegram/bot` is reachable
   from the public internet (curl it from a different network).
3. If you set `secretToken`, it matches the one saved in your bot config.
4. `Bot → Webhook → Enable` is on. When it's off the receiver 404s.

**Queue grows without draining**
Usually means Telegram is returning 4xx for every retry — check the "last
error" column. Fix the underlying issue (invalid chat id, missing scope) and
either **Flush now** or delete the affected entries.

---

## User account (MTProto)

The **User** service acts as your own Telegram account (via gramjs), unlocking
capabilities the Bot API cannot offer: reading historical messages, listing
your contacts, chatting from your personal identity, pinning/archiving/muting
chats server-side.

### Prerequisites

1. Go to <https://my.telegram.org/apps>, create an app (any name/description),
   and copy `api_id` (a small integer) and `api_hash` (32-character hex).
2. Have your phone handy — Telegram will send a login code either to another
   active session in the app or via SMS.

### Connect

1. Open **Settings → Integrations → Telegram → User**.
2. Paste `api_id` and `api_hash`. Both are stored encrypted in the SecretsStore.
3. Enter your phone number in international format (e.g. `+14155551234`) and
   click **Send code**. Telegram delivers a 5-digit code to the app first,
   falling back to SMS.
4. Enter the code and click **Verify**. If your account has 2FA, a password
   prompt appears — enter your Telegram cloud password and re-submit.
5. You should see **Signed in as @your-username**. The service is now
   connected; the assistant can call `telegram_user_*` actions.

### What gets stored locally

| File                                                         | Contents                                                                                          |
|--------------------------------------------------------------|---------------------------------------------------------------------------------------------------|
| `data/integrations/secrets.json`                             | Encrypted: `api_id`, `api_hash`, and the gramjs session string.                                   |
| `data/integrations/telegram/contacts.json`                   | 30-minute cached contact list.                                                                    |
| `data/integrations/telegram/chats.json`                      | 30-minute cached dialog list (last message, unread, pin/mute/archive flags).                      |
| `data/integrations/telegram/messages.json`                   | Raw messages you've fetched (via `telegram_user_get_chat_history`). Capped at 20k per chat.       |
| `data/integrations/telegram/index.json`                      | flexsearch full-text index rebuilt from the message archive on startup.                            |

Everything is local. Nothing is sent to Anthropic or any third party — the
assistant only sees the results of the actions you (or it) explicitly call.

### Search

The **User** service builds a **local full-text index** over messages you've
fetched. Ask *"Find the message from Bob about the Q3 budget"* and the
assistant calls `telegram_user_search_messages` with `senderId` + `query`.
Filters: `chatId`, `senderId`, `since` / `until` (epoch seconds), `limit`.

The index is populated by `telegram_user_get_chat_history` — the assistant
knows to fetch history first if it needs a corpus to search. You can pre-warm
the index for a specific chat by running `telegram_user_get_chat_history` a
few times with a growing `offsetId`.

### Chat management

`telegram_user_mute_chat` / `_unmute_chat`, `_archive_chat` / `_unarchive_chat`,
`_pin_chat` / `_unpin_chat` all sync **server-side** via MTProto — the change
appears on every Telegram device within seconds — and update the local cache
so BOS's Do-Not-Disturb filter takes effect immediately.

**Muted chats are silenced everywhere**. Both bot-service and user-service
notifications for a muted chat are dropped before ever reaching the
Notifications inbox / badge, so a muted group can't ambush you regardless of
which service surfaced the message.

### Disconnect

Click **Disconnect** on the User card. This:

- Deletes the encrypted session string, `api_id`, and `api_hash`.
- Wipes `contacts.json`, `chats.json`, `messages.json`, and `index.json`.
- Revokes the `telegram:user.*` scopes so the assistant loses those actions.
- **Leaves the Bot service untouched.**

If you want to log out from Telegram's side too, do that in your Telegram app
under Settings → Devices; disconnect here only forgets the credentials
locally.

---

## Out of scope (still Phase 2+)

- Voice / video calls.
- Telegram Stories.
- Telegram Payments / Mini Apps.
- End-to-end encrypted "Secret Chats" (they never reach any client but the
  originating one).

Track progress in `specs/user-specs/telegram-integration/`.
