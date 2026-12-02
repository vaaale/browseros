# Using the Assistant

Open **Assistant** from the desktop or dock. This page explains the chat, the side
panels, and how the assistant shows its work.

---

## Conversations (left panel)

- **New conversation** — starts a fresh thread.
- **Switch** — click any conversation to resume it; its messages reload from disk.
- **Row menu (⋯)** — hover a conversation and open its menu to **Rename**,
  **Archive** (or **Unarchive**), or **Delete** it. See
  [Archiving conversations](archiving-conversations.md) — archiving hides a
  conversation without deleting anything.
- **Archived section** — the always-visible list at the bottom of each agent's
  conversations, holding what you've archived.
- **Green dot** — a conversation with a run in progress *right now*. Conversations
  run independently, so you can start one, switch away, start another, and come
  back: nothing is paused, killed, or truncated by switching. See
  [Running several conversations at once](#running-several-conversations-at-once).

Each conversation is saved as a file in your VFS (`Documents/Chats/<id>.json`),
so history survives reloads. New conversations get an **auto‑generated title**
after the first exchange (you can rename them; your title is never overwritten).

You can hide the panel with the **left‑panel** button in the chat header.

---

## The chat (center)

Type a request in plain language and send it. The assistant streams its response,
rendering:

- **Markdown** — formatted text, lists, tables, links.
- **Code blocks** — with syntax highlighting.
- **Inline HTML previews** — fenced ```` ```html ```` blocks render in a sandboxed
  frame.
- **MCP‑UI panels** — some MCP tools return interactive HTML, also shown safely in
  a sandbox.

A **running / Ready** indicator in the header tells you whether the assistant is
busy or finished.

**The message box** grows as you write, up to half the chat's height, after
which it scrolls. Drag the small bar on its top edge to make it taller (or
shorter); it keeps that height from then on, and still grows when a message
needs more. While you read the end of the conversation, it stays in view above
the box as the box grows.

**Attaching files** — the paperclip attaches images and PDFs to your next
message. Each file is saved under **Attachments** in Files first; if one cannot
be saved, the box says which file and why, and that file is not attached.

**Preparing…** — before a reply starts, an installed item may need a moment to
get ready (re-indexing a long chat, for example). The chat then shows a spinning
**Preparing…** row with what is being prepared ("Preparing… re-indexing 340 of 912
messages") until the reply begins. It is working, not stuck; **Stop** ends it at
once.

The **thumbs up / thumbs down** buttons under a reply rate it. You can rate a reply
once the assistant has finished — while a reply is still running the thumbs are
greyed out ("A reply is running — rate it when it finishes"), because a rating
given mid‑run could not be saved safely.

### Other versions of a reply

**Regenerate** (the circular arrow under the latest reply) asks for a new
answer to the same message — and **keeps** the one you had. Once a reply has
more than one version, **‹ 2 / 3 ›** appears under it and stays visible:

- **‹ ›** switch between the versions in place. The one shown is the one the
  assistant sees from then on; switching never starts a reply or speaks.
  While a reply is being written the new version counts as the newest
  (**4 / 4**) and the arrows wait until it has finished.
- **Delete this version** (the bin beside Regenerate) removes the version
  shown and shows the next one. The last version cannot be deleted — use
  *Delete last turn* on your message for that.
- A rating belongs to the version you gave it on.
- Only the **latest** reply can be switched. When you send the next message,
  the earlier reply keeps its versions, frozen: hovering it shows **2 / 3**,
  without arrows. *Delete last turn* makes it the latest reply again, and its
  arrows come back.
- If a regenerate fails, the error card shows **‹ – / 3 ›** beside **Retry**:
  the arrows bring one of your kept versions back (and the error goes), and
  Retry asks again — keeping every version. A reply whose error had nothing
  kept behind it is retried as before.
- Editing and resending your message replaces the message — its replies,
  every version included, go with it.

### Steering a reply while it is being written

You don't have to wait for the assistant to finish. The message box stays usable
while a reply is streaming or a tool is running — type a correction ("try
searching for X instead of Y") and send it.

- It appears in the transcript straight away, marked **Steering**, so it reads as
  *extra information about the current task*, not as a new request.
- The assistant folds it in at its next step. It does **not** restart, and it does
  **not** interrupt a tool that is already running — so nothing in progress is
  thrown away.
- Send as many as you like; they arrive in the order you sent them.
- If the run happens to finish before the assistant gets to it, your message is
  simply kept in the conversation as the next thing you said. It is never lost.
- The **Stop** button stays next to **Send** while a run is going, because
  stopping and steering are different things.

Steering works from any window: if you have the same conversation open twice,
a correction typed in one appears in both and reaches the run either way.

### Running several conversations at once

Start a long task, switch to another conversation, and start a second one. Both
keep running:

- Each running conversation shows a **green dot** in the list.
- Coming back to one shows its full transcript, including whatever it did while
  you were away.
- When a conversation you are *not* looking at finishes, a **Background run
  finished** notice appears in the corner with **Open** and **Dismiss**. You won't
  get one for the conversation already on your screen — you can see that yourself.

### Talking and listening

The buttons to the left of the message box control voice:

- **Microphone** — speak instead of typing. How it activates (push‑to‑talk, a wake
  word, or holding a key) is set in **Settings → Voice**.
- **Speaker** — turn spoken replies on or off. When it's on (green), the assistant
  reads its answers aloud, whether you typed them or spoke them; click it again to
  mute, which also silences whatever is playing right now. Speech starts while the
  answer is still being written, a sentence at a time — with an engine that streams
  (Higgs Audio on sglang-omni), each sentence starts as soon as its first sound is
  ready.
  The voice it speaks with is chosen in **Settings → Voice → Provider**, and what
  it reads in **Speak**: everything, only "quoted" speech, or everything except
  \*asterisk\* text (asterisks themselves are never read aloud). Picking an
  installed voice (such as Higgs Audio) shows its own settings right there —
  where its server is, which voice to use — with a **Save** button.
- **Video** — only shown if you have an avatar installed (such as Live Avatar).
  Turning it on opens a small window in the upper left with the assistant's face,
  already connected, and speaks replies through it. Turning it off keeps spoken
  replies and just closes the face.

**A voice for this conversation.** The small arrow beside the speaker opens **Voice
options**; its first part, **This conversation**, gives the chat you are in a voice
of its own — any voice of any installed engine that lists its voices, grouped by
engine — and, where the engine allows it, its **Speed**. That chat is then spoken
by that engine, in that voice, even when Settings → Voice uses another engine; other
chats are unchanged. The first entry, *Settings → Voice (…)*, goes back to the
global voice. If the voice's engine is later uninstalled, the chat's replies are
**not spoken** rather than spoken in some other voice, and the microphone's bubble
says why: *Not spoken: this conversation's voice “Mira (cloned)” is a Higgs Audio v3
voice, and Higgs Audio v3 is not installed. Pick another voice in Voice options.*

Spoken replies start off, and stay off until you ask for them. These buttons are
the only switches for output — Settings covers the voice, engine and microphone
behaviour, not whether voice is on at the moment.

A few things worth knowing:

- Closing the face window is the same as switching the video button off; you keep
  audio.
- Switching the speaker off closes the face too, since video includes sound.
- If the avatar can't connect, the window tells you why and offers to continue with
  audio only — you never end up with a silent assistant.
- The face doesn't come back by itself after a page reload (nor does any window).
  Your audio preference does.
- Any window, the face included, can be pinned on top with the pin button at the
  right of its title bar — handy for keeping the assistant visible while you work
  in another window.

### Live activity cards

The assistant doesn't just give you a final answer — it shows its work **as it
happens** as collapsible cards:

- **Thinking / reasoning** — the model's reasoning (for models that expose it).
- **Tool calls and results** — each action it takes (open app, read file, …).
- **Sub‑agent activity** — when it delegates, the sub‑agent's own steps stream in,
  **nested** under the delegation so you can see who did what.

**Each tool completes on its own.** When the assistant runs several independent
tools at once (e.g. delegating to several sub‑agents in parallel), every tool's
card flips to **done** the moment *that* tool finishes — not when the slowest one
in the group does. The fast ones stop spinning as soon as they're actually done,
so you can see real progress instead of one big "everything finished" burst.

**Delegations stream their output live.** While a sub‑agent is still working, its
own tool results appear in the delegation's card **as each one completes** (with a
"n of m nested" counter), rather than as a single dump when the delegation returns.

**The card is a recursive, human-readable tree.** A card's header is a one-line
action summary — *"Read file /path"*, *"Web search for …"*, *"Delegate to
Researcher"* — not a raw JSON blob. Click the header to expand it; inside, the
**Input** and **Output** sections each open and close **independently** (both
start collapsed):

- **Input** shows the tool's arguments as structured key–value rows, with the main
  one (the path, query, URL, …) emphasised. The **raw** button switches it to the
  full JSON dump if you want to see exactly what was sent.
- **Output** renders the result as its natural type — Markdown, syntax‑highlighted
  JSON, or highlighted code — with a small label saying which, and a **copy**
  button on JSON/code. For a delegation, the Output is the list of the
  sub‑agent's own tool‑call cards: the same card, one level in, so you can drill
  into a sub‑agent's nested work exactly as you would any other tool call (and
  recurse again if that sub‑agent delegated further).

A card expands when its event arrives and **auto‑collapses** shortly after (or when
the next event comes in), leaving just a heading. You can click any card to expand
or collapse it manually at any time.

---

## Tools / Skills / MCP (right panel)

Three tabs describe what the current agent has available:

- **Tools** — the actions the assistant can take, grouped by area (OS, Files,
  Config, Sub‑agents, Memory, Skills, MCP, Dev, Docs, Assistant, Workflows).
  The wrench colours reflect the selected agent's allowlist and this
  conversation's discovered tools — **green** = granted, **orange** = deferred
  and not yet discovered, **blue** = deferred and discovered in this
  conversation, **grey** = not granted (a legend at the top of the tab repeats
  this).
- **Skills** — the reusable procedures in the library, with a one‑line summary
  each. See [Skills](../self-improvement/skills.md).
- **MCP** — connected MCP servers and a live **connected / disconnected** status
  for each.

Hide the panel with the **right‑panel** button in the header.

---

## If the assistant can't respond

If no AI provider key is set, the chat shows a banner ("No API key set …") with a
button to open **Settings → AI Provider**. Add a key (or point at a local model)
and try again. See [AI Provider](../settings/ai-provider.md).

---

## Reasoning ("thinking") models

If you use a reasoning model that "thinks" before answering, BOS surfaces that
reasoning as a **thinking** card. Make sure **max output tokens** is large enough
in Settings — these models spend tokens on hidden reasoning first, and too small a
cap can yield an empty reply. See [AI Provider](../settings/ai-provider.md).
