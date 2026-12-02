# Voice mode

Specs: `bos-system-specs/033-pluggable-voice-engines/spec.md` §9a (engines, the
single-producer rule) and `036-embodied-presence/spec.md` (the output model and the
agent's face), both in the external spec store.

Voice has two halves, switched on from the Assistant input row:

- **Input** — the microphone button. Activation mode (push‑to‑talk, wake word,
  key‑to‑talk) is configuration and lives in Settings → Voice.
- **Output** — the speaker and video buttons beside it.

Output is **one setting with three values**, `VoiceConfig.voiceOutput`:

| value | meaning |
| --- | --- |
| `off` | replies are text only; nothing is synthesized |
| `audio` | replies are spoken |
| `avatar` | replies are spoken by an embodied engine in the presence window |

The speaker button maps `off → audio` and anything else `→ off`. The video button
maps `≠ avatar → avatar` and `avatar → audio`. It is deliberately not two
booleans: "video means audio and video" is an invariant, and two flags can always
be made to contradict it. There is no representable state with a face on screen and
the sound off.

`voiceOutput !== "off"` is the **only** gate on speech. Earlier models had a
separate "enable voice mode" checkbox and then a `speakReplies` boolean; both are
migrated on load and disappear from `voice-config.json` on the next save. Settings
owns *how* voice works; the Assistant owns *whether it is on right now*.

---

## Files

- `src/hooks/useVoice.ts` — the input side and the turn: mic capture and VAD
  (Silero, with an energy‑RMS fallback), STT, auto‑submit, barge‑in. It speaks
  nothing itself (061): its "speaking" status follows the desktop's speaker while
  that speaker is speaking this conversation's run.
- `src/lib/voice/client/speech-controller.ts` — **the desktop's one speaker**
  (061): the queue, the per‑message cursors, requests served in order, settlement,
  leases. `desktop-speech.ts` builds it with the browser's TTS call and player
  (`speech-client.ts`: `synthesize`, `play`, `complete`) on the page's ONE
  `AudioTimeline` (`audio-timeline.ts`, 070); `SpeechControllerHost.tsx` mounts it
  on the desktop beside `PresenceHost`.
- `src/lib/voice/client/audio-timeline.ts` — the desktop's one player (070): one
  `AudioContext` per page, every segment — a streamed one chunk by chunk, a whole
  clip, a clip played elsewhere — scheduled on its clock at the timeline's end.
- `src/lib/voice/speech-wire.ts` — the streamed TTS answer's lines, read by
  `tts/stream-body.ts` (which writes them) and `client/speech-stream.ts` (which
  reads them) — see *Streamed speech* below.
- `src/lib/voice/client/preview-source.ts`, `settings-preview.ts` — a preview as a
  speak request: an app's (the voice broker) and Settings → Voice's.
- `src/lib/voice/speech-claims.ts` + `/api/voice/claims/{renew,settle}` — speech
  claims and settlement, decided on the server (see *Speech settlement* below).
- `src/lib/voice/client/config-store.ts` — the ONE client-side copy of the voice
  config, shared by the mic button, Settings and the presence host. Every consumer
  used to fetch `/api/voice` for itself; two such copies disagreeing is what let
  TTS run with the setting off.
  A failed load is kept as the store's `error` (`useVoiceConfigError`) and shown
  by Settings → Voice, rather than swallowed into an endless "Loading…".
- `src/lib/voice/client/status-store.ts` — is the agent speaking right now.
  Published by `SpeechControllerHost` from the speaker's state, consumed by the presence window (which lives in another
  window entirely, so a prop won't reach it).
- `src/components/voice/VoiceMicButton.tsx` — mic button, speaker and video
  toggles, waveform, activation popover. Mounted once per chat by `ChatInputV2`.
- `src/components/voice/PresenceHost.tsx` — turns `voiceOutput === "avatar"` into a
  window. Mounted on the **desktop**, not in the Assistant.
- `src/apps/presence/` — the hidden, singleton window that hosts an engine's
  surface.
- `src/lib/voice/presence.ts` + `src/app/api/voice/presence/route.ts` — the
  presence lease and the engine-session lifecycle.
- `src/components/voice/VoiceActivationPopover.tsx` — activation mode / wake word /
  threshold, without duplicating the speaker toggle next to it.
- `src/components/apps/settings/VoiceTab.tsx` — engine, STT, VAD, activation
  configuration. Debounced saves **accumulate** pending patches; replacing them
  drops fields silently. Its pickers (STT models, voices, languages) show WHY a
  list is empty or partial: each route answers `{ <list>, error? }`, and a failed
  request is shown beside the picker rather than read as "none". OmniVoice's
  alias picker reads OmniVoice's entry of the one voice library (066, below);
  with OmniVoice down that entry carries its `error` and the picker falls back
  to typing the voice.
- `src/components/apps/settings/VoicesSection.tsx` + `CloneVoiceDialog.tsx` —
  the active engine's voices, cloning and deleting (066, below).
- `src/components/voice/ConversationVoicePicker.tsx` — the popover's **This
  conversation** section (066).
- `src/lib/voice/config.ts` — load/save plus the migration of the legacy
  `enabled`/`speakReplies` booleans. `voiceOutput` defaults to `"off"`: BOS never
  speaks unless asked. Only a *missing* `voice-config.json` means "use the
  defaults"; a damaged one is an error (`GET /api/voice` answers 500 with the
  cause and a save is refused), because read as defaults the next save would
  overwrite the user's settings (`tests/voice/voice-config-damaged.test.ts`).
- `src/lib/voice/voice-hook.ts` — the Assistant's system‑prompt addition telling
  the agent its replies are spoken, emitted only when `voiceOutput !== "off"`. It
  has no catch of its own: a config failure is logged with its cause by the hook
  pipeline. The **active engine's** cue instructions are not here: they are the
  `voiceCues` instruction block (`src/lib/voice/cue-instructions.ts`, 061), filled
  for every spoken (chat) run — an app's too — so an item composing its own prompt
  places them like any other block (see *Speech cues* below).
- `src/lib/voice/speak-filter.ts` — the *Speak* setting (`VoiceConfig.speak`): what
  of a reply is read, applied by the one segmenter.
- `src/lib/cues/cues.ts` — speech cues: the streaming `CueFilter`, `separateCues`,
  `renderWithCues`, and the vocabulary types engines declare.
- `src/lib/voice/engine-registry.ts`, `src/lib/voice/tts/` — pluggable engines and
  the audio‑sink handoff (see spec 033).
- `e2e/voice-tts-toggle.spec.ts` — stubs `/api/voice/tts` and counts calls, so
  "silent when off" and "exactly once when on" are enforced.

---

## Speech cues

Spec: `user-specs/voice/054-expressive-speech/spec.md`.

The agent can write **speech cues** for the voice — `[[amusement]]`, `[[sigh]]`,
`[[long_pause]]`, or `[[name: value]]`. A cue name is lower‑case, no spaces; inside
code (a fenced block or an inline span) there are no cues, and any `[[` that does
not open a well‑formed cue is plain text (Bash's `[[ -f x ]]`, `[[Page Title]]`).

**Cues are separated where model text enters BOS, and nowhere else.** The agent
loop runs every text delta through one `CueFilter` (`agent-loop.ts`), so:

- `text_delta` events and a message's `content` are **always clean**. Every reader
  of them — the chat, titles, memory, compaction, integrations, copy, a
  delegation's returned output — is clean by construction. Do not add a strip call
  anywhere; if something shows a cue, the separation was bypassed.
- Each cue travels as a `cue` run event `{ messageId, at, name, value? }` and is
  stored beside the content as `ChatMessage.cues` (offsets into the clean text;
  absent when there are none — older readers see an ordinary message).
- Only the **model's own context** gets them back inline (`forModel`, `agent-loop.ts`), so
  it sees what it wrote and stays consistent.

The filter holds back a possible cue until it closes; one that never closes (or
runs past 4 000 characters) is released as the text it was. Its streaming output
and the one‑shot `separateCues` of the whole turn are tested to agree at every
split point (`tests/assistant/speech-cues.test.ts`).

**The engine owns the vocabulary.** A `VoiceEnginePlugin` may declare
`cues: { name, kind: "delivery" | "positional", group? }[]` and
`promptInstructions(config)`. The *active* engine's instructions are the
`voiceCues` instruction block while output is on (061) — so they reach an app's run
too, exactly once, wherever its item's `composeSystemPrompt` places them, and BOS's
own composition puts them last, just before the voice‑mode guidance. No agent
prompt lists any engine's tags (the assistant's old `## Voice mode` section with
OmniVoice's list is gone).
`/api/voice/tts` takes `{ text, cues: { delivery, marks } }` and hands an engine only
the cues in its own vocabulary — an engine with none gets clean text and no cues
argument. OmniVoice declares its tags and advertises them in voice‑clone mode only,
writing each as its native `[tag]` (`tests/voice/engine-cue-vocabulary.test.ts`).

**Settings → Voice works with any engine.** An engine may implement
`status(config) → { ok, detail }`; the **Check** button beside the provider asks
the active one (`GET /api/voice/status`, `src/lib/voice/engine-status.ts`) — a check
that throws is shown as not‑ok with its cause, and an engine without `status()` is
shown as unable to tell (`tests/voice/engine-status.test.ts`). **Preview voice**
speaks `previewSample()` (`src/lib/voice/preview.ts`): a friendly emotion, a sound
after the greeting and a pause before the question — each only if the active
engine's vocabulary has it, so an engine without one is previewed as plain text.
Since 070 it is a speak request on the one desktop speaker (`settings-preview.ts`,
claim null, the global voice): it waits its turn behind speech already playing
(070 Q-4), is streamed where the engine streams, and is spoken whatever the voice
output switch says. The button follows the speaker's `bos` state for its run —
*Waiting to speak…*, *Playing…*, or the failure. Settings has no player of its own
(`tests/voice/settings-preview.test.ts`, `e2e/070-streamed-speech.spec.ts`).

**A plugin engine's settings are drawn beside it.** An engine has no settings schema
of its own: its settings are its item's settings panel (`registerSettingsPanel`,
[plugin pipeline §10](../plugins/plugin-pipeline.md)). An item has at most one
panel, under its own id, so the engine's owner names it — `GET /api/voice` gives
each item engine whose item registered a panel a `settingsNamespace`
(`src/lib/voice/engine-settings.ts`), and VoiceTab draws that namespace through
the generic `ConfigForm` (`EngineSettings.tsx`) when the engine is selected. The form
saves only the fields edited on it, so a page opened before an edit elsewhere (the
assistant's config tools) never writes the old value back
(`tests/voice/engine-settings.test.ts`, `e2e/voice-engine-settings.spec.ts`).
BOS's built-in engines have no `settingsNamespace`; VoiceTab draws their fields
itself.

**Voice is that panel's only page** (066 FR-020) when every voice engine its item
registers is an ordinary one: `voiceDrawsPanel(itemId)` (`engine-settings.ts` — at
least one engine in the item's ledger, none declaring `playAudio`) makes
`pluginSchemaFor` mark the schema `drawnIn: "voice"`. It stays listed by
`GET /api/config` — EngineSettings reads it there, PATCH saves it, the assistant's
config tools list it — but the Settings sidebar leaves it out, and `checkSettingsLink`
answers a link to it (`{ tab: "plugin:higgs-tts" }`) with `{ tab: "voice" }`. An item
with an **audio sink** (live-avatar) keeps its tab: a sink works whatever engine is
selected, and Voice draws only the selected engine's panel
(`tests/config/engine-panel-tab.test.ts`, `e2e/066-conversation-voices.spec.ts`).

---

## One speaker for the desktop

Every reply BOS speaks — the Assistant's, Build Studio's, an app's — is spoken by
ONE `SpeechController` (`src/lib/voice/client/speech-controller.ts`), owned by the
desktop. **Do not add a second producer.** There have been two kinds: a passive
`VoiceTTSPlayer` mounted by `AssistantChatV2`, which disagreed with `useVoice` about
whether output was on (replies spoken after the user turned speech off,
synthesized twice when both agreed); and `useVoice` itself, which owned the queue
and the player per CHAT WINDOW — so the Assistant and Build Studio, each mounting
one, spoke two live replies over each other (061 G‑1).

A run is spoken because whoever started it asked, **with the run**: `speak: true`
on `POST /api/assistant/runs` (`run-client.ts` sends it while voice output is on;
an app sends it through `__bos.assistant.startRun`). With voice output on, the
server answers with a **claim**, and the starter hands the run to the speaker with
a source of its text — the chat store for a BOS chat, the app's broker for an app.
A run the server did not claim (voice output off) is not spoken. A run started in
another tab is not spoken in this one.

- **Requests are served in order** (061 C‑2): a request waits for the one before it
  to finish rather than cutting it off. Later requests keep segmenting as their
  text streams, so nothing is lost while they wait.
- **A stop stops everything**: barge‑in, the speaker button, voice output switched
  off (from anywhere, an app included). An app's `voice.stop()` stops only its own.
- **Speech outlives its window.** The chat store and its run attachment are
  page‑level, and an app's broker is HELD while the speaker follows its run, so
  closing the window that asked does not silence a reply mid‑sentence.
- **A run's messages are fixed once it has ended.** The chat store's source
  (`chatStoreSource`, `src/lib/voice/client/chat-speech-source.ts`) counts as
  the run's every assistant message that was not in the store when it was
  asked. After the run reports `ended` that set no longer changes: switching
  between a reply's kept versions (064) lands only after a run — it is refused
  during one — and brings in messages that were never in the store, which would
  otherwise be spoken while the regenerate's audio was still playing. A switch
  speaks nothing (064 FR‑008); a regenerate that is spoken speaks its own reply
  only.

Each **assistant message id** gets one `MessageSegmenter`
(`src/lib/voice/segments.ts`), which takes the whole text so far and remembers how
much of it it has handed out — so a source reports snapshots, and a speaker that
subscribes late loses nothing:

1. **Streaming** — segments are queued as their sentences complete, so speech
   starts before the reply is finished.
2. **Finalized message** — whatever the stream did not cover is spoken then;
   finishing a message twice yields nothing new.

A **segment** ends at a sentence boundary — while streaming, only punctuation
followed by whitespace counts, so "3." is not cut off from "3.14". The first segment
of a message is one sentence; later ones join up to two. Every segment carries the
**delivery cues** active at its start, so an emotion set once lasts the whole reply;
a change of delivery starts a new segment (mid‑sentence if it must — an engine
applies delivery to its whole request) and `[[plain]]` clears it. **Positional**
cues go to the segment they stand in; one at the end of a sentence belongs to the
next. Cues outside the active engine's vocabulary are dropped there
(`tests/voice/segments.test.ts`).

Step 2 is not a fallback for rare cases; it is the only path that fires for short
replies: a reply that arrives in a single delta may be finalized before the stream
is ever reported.

A run's messages are the assistant messages that were not in the store when the
run was ASKED for (`chatMessageIds`, taken before the POST), plus the one
streaming — so history is never read aloud, and a reply that lands before the
source exists is still known to be the run's. The live text must only grow: the
chat store's `markRunStarting` once reset a run another attach had already started
applying, losing its first delta, and speech then said "t one." for "Assistant
one." (`tests/assistant/mark-run-starting.test.ts`).

**What is read** is the *Speak* setting (Settings → Voice, `VoiceConfig.speak`),
applied by the segmenter before it cuts segments (`speak-filter.ts`):
`all` reads everything, `no-asterisks` drops single‑`*asterisk*` narration
(`**bold**` is emphasis, and read), `quoted` reads only `"quoted"`/`“curly”` speech.
A **preview** (Settings → Voice's, or an app's) says its whole sample whatever this
setting is (`SpeakRequest.speak: "all"`): with `quoted` a sample with no quotes was
filtered to nothing and no request was made (`tests/voice/preview-speak-mode.test.ts`).
Asterisks themselves are never read. Its output only grows while a message
streams: an open span holds back at most the rest of its LINE, and a stray asterisk
is literal once the line ends. Cues in dropped text are dropped with it; a delivery
cue that began there still applies to what is read after it
(`tests/voice/segments-speak.test.ts`). A sentence ending in a closing quote
(`back."`) is a sentence end.

Segments go through one `SpeechQueue` (`src/lib/voice/client/speech-queue.ts`,
framework‑free, engine call and player injected). **Segment n + 1 is synthesized
while n plays**, so a reply is continuous speech instead of sentence – silence –
sentence; exactly one synthesis runs at a time and at most one runs ahead of
playback (the reference server serves one request at a time). "One at a time"
means until the synthesis is **complete** — for a stream, until it has ended, not
on its first chunk (070 G-4) — and the next segment is handed to the player once
the current one is all on the timeline, so it starts at its end exactly (070
design D-9). A stop aborts playback and the prefetch, drops the queue, and calls
`/api/voice/interrupt` so the engine stops too — its failure is logged, not
swallowed. A segment that cannot be
synthesized or played shows "TTS error: …" (an app hears it through
`voice.onState`), its message settles `failed`, and the rest of **that message** is
dropped;
 speech never skips past a gap the user cannot
see (`tests/voice/speech-queue.test.ts`). Cue events precede the text they stand in
(`agent-loop.ts`), so the segmenter never sees text before its delivery cue.

### Speech settlement — decided on the server

An item's plugin runs on the server, and some of its work must wait for a reply's
speech (the role‑play item makes a scene image only after the reply has been
heard). So every assistant message of a chat run settles **exactly once**, on the
server (`src/lib/voice/speech-claims.ts`), and items hear it through the observer
hook point `onSpeechSettled(settlement, ctx)` — scoped like every hook, so an item
hears only its own conversations':

| Outcome | Decided by |
|---|---|
| `spoken` / `stopped` / `failed` (with the engine's message) | the desktop that claimed the run reports it (`POST /api/voice/claims/settle`) — only once the message is FINAL, since the server learns of a message from the run's own `message` event |
| `not-spoken` | the run ended and nobody claimed it (voice output off, or nobody asked) |
| `stopped`, "speech ended: the desktop went away" | the claim's **lease** lapsed: the desktop renews it every 4 s (`POST /api/voice/claims/renew`) while it holds the claim — speaking or waiting — and a closed tab renews nothing |

No outcome depends on a browser remembering to report: each has a server‑side end
(the run's end, the lease's timer) — the presence lease's rule, *liveness is
something the renderer proves*. A desktop whose report could not be delivered stops
renewing, so the lease settles what is left. A finished claim answers a late or
racing report with what was decided (`{ already }`) for the runs' own five‑minute
retention. Claims are in‑process: a claim lives where its run runs, and every
request about it goes to the origin that started it (`tests/voice/speech-claims.test.ts`,
`e2e/061-app-voice.spec.ts`).

### Apps

An app with the **`voice`** capability — declaration‑gated, like `assistant`: speech
is heard by everyone in the room — asks for a run to be spoken by starting it with
`__bos.assistant.startRun({ …, speak: true })` (the gate requires `voice` as well as
`assistant` for that, `capability-gate.ts`). `__bos.voice` adds `stop()` and
`onState(cb)` for its OWN speech, and `getOutput()` / `setOutput(mode)` for the one
voice output setting — an app's speaker button changes it everywhere, and the
Assistant's changes it for the app (`voice-broker.ts`). `onState` carries the switch
too (`state.output`), pushed again whenever it changes from anywhere, so an app's
own button follows the Assistant's. Its `speaking` is true only while a clip of the
app's PLAYS; `pending` (061 FR-021a) is true while the app has speech playing or
waiting — synthesizing, between segments, queued behind another caller's — which is
what `stop()` would silence, and what a Stop button should follow. The speaker follows an app's
run as one more subscriber of the app's broker session: no second event stream, and
nothing but the broker reads an app's run (059).

---


## Streamed speech (070)

Spec: `user-specs/voice/070-streamed-speech/`. A segment is heard as its audio
arrives, not when its synthesis is over (the new Higgs server's first chunk is ready
at ~0.2 s; the whole clip at ~2 s).

**The engine.** `stream({ text, config, sessionId, cues?, voice?, signal })` →
`{ format: { sampleRate, channels, encoding: "pcm16" }, audio: AsyncIterable }`. It
resolves when the format is known — for a server, when its headers arrived — so a
refusal before audio (an unknown voice: an error named `VoiceNotFoundError`)
rejects there, framed as `speak`'s. `capabilities(config)` may switch `stream` or
`deleteVoice` off for the engine's CURRENT configuration (higgs-tts: only its
sglang-omni API streams and deletes); core asks `engineCapabilities` on every use —
the route, the library's `canDelete`, delete — and caches nothing.

**The route** (`POST /api/voice/tts { …, stream: true }`). The audio sink is chosen
first; with one, the segment is `speak`ed whole for it (it lip-syncs a clip). Else,
when the engine can stream now, the answer is NDJSON (`speech-wire.ts`):

| line | |
|---|---|
| `{"type":"format","sampleRate":24000,"channels":1,"encoding":"pcm16"}` | first; checked by core — a rate is never guessed |
| `{"type":"audio","data":"<base64>"}` | as each chunk arrives, any byte count |
| `{"type":"end","durationMs":…,"bytes":…}` | last, the duration computed by core |
| `{"type":"error","error":"<the engine's words>"}` | last, when it broke — or "sent no audio" |

Anything else — no `stream` asked, a `_bypassEngine` call, an engine that cannot
stream now — is answered as before, in JSON (told apart by content type). Every
refusal known before audio keeps its status and `voiceFailure`. `req.signal` aborting
and the body being cancelled both abort the engine's signal
(`tests/voice/tts-stream-route.test.ts`).

**The browser.** `speech-client.ts`'s `synthesize` asks for a stream and resolves on
the `format` line; `complete(clip)` resolves when the stream has ended. The one
`AudioTimeline` schedules each PCM chunk as an `AudioBufferSourceNode` at the
timeline's end (`max(end, now + 20 ms)` — never in the past), keeping a split
sample for the next chunk, each buffer at its own rate; a whole clip is decoded and
scheduled the same way; a clip played elsewhere holds its place for its exact
`durationMs` (an answer without one is an error, never 3 s). A segment has played
when its last buffer has ended — that is when a message settles `spoken`. A stop
stops every source at once. A stream that breaks plays out what arrived, then its
message settles `failed` with the cause; a cut connection is *the speech stream was
cut off after <s> s of audio: <cause>*. A context the browser will not start
(autoplay) fails the segment, named, after 1 s. No `new Audio()` is on the speech
path (`tests/voice/audio-timeline.test.ts`, `desktop-speech-stream.test.ts`;
`e2e/070-streamed-speech.spec.ts` plays a real stream in a real browser).

## A voice per conversation (066)

Spec: `user-specs/voice/066-conversation-voices/`.

A **voice** is `{ engine, id, params? }` (`src/lib/voice/types.ts`) — the engine it
belongs to, an id that engine understands, and parameters it declared. **The voice
picks the engine** (C-2): a conversation whose voice is higgs' is spoken by higgs
while Settings → Voice uses OmniVoice, and is taught higgs' cues. A conversation
without one speaks in the global voice, exactly as before.

**The engine contract** (`VoiceEnginePlugin`, `src/lib/bos-plugins/types.ts`):

| member | meaning |
|---|---|
| `voiceParams: VoiceParamSpec[]` | declared ⇔ the engine honours a per-request voice; the parameters a voice may carry (`number`/`integer` with a range, `boolean`, `choice`). `[]` = none. A `choice` may declare an **earlier form** (070): `earlier: { type: "number", min, max, map: [{ below \| upTo, value }, …, { value }] }` — the stored numbers it still accepts and the value each means today |
| `voices(config)` | its voices `[{ id, label, default?, cloned? }]`; `default` marks the voice it speaks when no conversation voice is given — what Settings → Voice speaks with when it is the global engine (067). Absent: no list; an id is passed as given (OpenAI-compatible) |
| `createVoice({ audio, mimeType, transcript, label }, config)` | make a voice from reference audio — core hands it **bytes**, never a path |
| `deleteVoice(id, config)` | delete one it made — declared only by an engine that can (C-9), and switched off by `capabilities` where its configuration cannot (070) |
| `capabilities(config)` | 070: `{ stream?, deleteVoice? }` for the CURRENT configuration — may switch a declared member off, never on |
| `stream({ text, config, sessionId, cues?, voice?, signal })` | 070: the segment as PCM as it arrives (see *Streamed speech*) |
| `speak(text, config, session, cues?, voice?)` | `voice = { id, params? }` is passed ONLY to an engine declaring `voiceParams`, with only declared params; it speaks in it or throws naming it. A voice its **server no longer has** is thrown as an error **named `VoiceNotFoundError`** (with `voiceId`) — 067, below |
| `promptInstructions(config, voice?)` | the cue vocabulary may depend on the voice (OmniVoice teaches tags in clone mode only, and a conversation's voice is never its clone source) |

`registerVoiceEngine` refuses, by name, `voices`/`createVoice`/`deleteVoice` without
`voiceParams`, `deleteVoice` without `createVoice`, and a malformed parameter
declaration (`src/lib/voice/voice-check.ts`, the one policy the server and the
popover's sliders share). Built-ins: `openai-compatible` declares `speed` and no list;
`omnivoice` declares `speed` and `seed` and lists `alias:<name>` (built-in aliases and
the server's profiles) and `design:<instruct>` (Settings' current design), marking
Settings' alias (source *alias*) or design (source *design*) as `default` (067 A-6).
OmniVoice's clone source is a path on its server, not a nameable voice, so it is not
offered (O-2) — in clone mode it marks no default.

**A conversation's voice** is the `voice` key of its file — reserved in the
conversation store's one `NOT_METADATA` list beside `alternatives` (064), so
`patchMeta`/`create({ meta })` refuse it naming `setVoice` — and written by ONE
function, `setConversationVoice` (`src/lib/voice/conversation-voice.ts`), behind
`GET|PUT /api/assistant/conversations/[id]/voice`, `sdk.conversations.getVoice/
setVoice` and the app voice broker alike. It checks the caller owns the
conversation, the engine is installed and takes a voice, the params, and — for an
engine with a list — that the id is listed; it stores core's own `label` and
`engineLabel` snapshots (never the caller's), so a failure can name "Mira (cloned)"
and "Higgs Audio v3" after that engine is gone. A damaged value throws, naming the
conversation.

**Carrying it.** `startAssistantRun` reads the voice ONCE, before the run (with
voice output on), teaches that engine's cues (`voiceCuesBlock(voice)`) and answers it
beside the claim (`POST /api/assistant/runs` → `{ runId, claimId, voice }`); a change
mid-reply applies to the next reply. The desktop's `SpeakRequest` carries it; every
queued segment carries its job's voice, so two conversations on two engines in turn
are each synthesized by their own (`speech-controller.ts`, `speech-queue.ts`); a
message is segmented by the voice's engine's vocabulary; a stop interrupts the engine
that was **speaking** (`POST /api/voice/interrupt { engine }`).

**A parameter's earlier form** (070 FR-018, FR-019). One policy in `voice-check.ts`:
`checkVoiceParams` accepts a value in either form; `currentParams(params, specs)` maps
an earlier-form value to today's. `prepareSpeech` hands the engine today's form,
`setConversationVoice` stores today's form, and `getConversationVoice` answers it —
read-time only, the file keeps what it holds. An app's picker uses the same function
as `__bos.voice.currentParams` (higgs-tts 0.3.0's speed: a conversation or a Role Play
card stored with `speed: 1.15` is spoken, and shown, as *fast*).

**Honesty at the TTS route.** `POST /api/voice/tts { text, cues?, voice? }` hands the
voice to `streamSpeech`, which picks the voice's engine or refuses by class: a
malformed voice or an undeclared/out-of-range param is 400; an engine without
`voiceParams` is 422; an engine not installed is 503 — the last two with
`voiceFailure: true` and the message *this conversation's voice “Mira (cloned)” is a
Higgs Audio v3 voice, and Higgs Audio v3 is not installed*. A reply is never
re-routed to another engine (C-3). `language` is refused (no contract carries it).
The desktop turns a `voiceFailure` into `VoiceFailureError`, the state's
`voiceFailure: true`, and the bubble *Not spoken: …. Pick another voice in Voice
options.* (`speech-error.ts`); the message settles `failed` with that text (061).
A failure also names **whose** speech it was: the state's `failedRunId` and
`failedMessageId`, beside `error`. `runId`/`messageId` name only what is playing, and
are gone by the time a failure is reported, so an app with several chats could not tell
which one's voice failed (found by role-play R4's voice banner).

**A voice the engine no longer has** (067 FR-008, C-4) — a cloned voice deleted on its
server. An engine throws an error **named `VoiceNotFoundError`** (`err.name`, optionally
`err.voiceId`): CommonJS plugin code cannot import core's class, so the contract is the
name — `#bos-plugin-sdk` exports `type VoiceEngineErrorName`. `streamSpeech` is the one
place it is recognised: it becomes core's `VoiceNotFoundError` with core's framing and
the engine's own words after — *this conversation's voice “Mira” is a Higgs Audio v3
voice, and Higgs Audio v3 no longer has it (Voice 'mira' not found …)*, or, with no
conversation voice, *Settings → Voice's voice is not on Higgs Audio v3's server: …*.
The route answers it **422**, with `voiceFailure: true` **only for a conversation's
voice** (the fix offered — pick another voice — is wrong for Settings' own). Every
other throw passes through as the plain 500 it was; an older BOS reports a named error
as the plain error it is. The client path needed no change.

**The voice library** (`src/lib/voice/voices.ts`):

| Route | |
|---|---|
| `GET /api/voice/voices?engine=&usage=1` | `{ engines, settings }`. `engines`: every engine that takes a voice: `{ engine, displayName, params, canList, canClone, canDelete, voices?, cues?, error? }` — `canDelete` from `engineCapabilities` now (070), so a capabilities answer that throws is the engine's `error` and no Delete; an engine whose list fails (5 s bound) carries its own `error`. **`cues`** (067 FR-005) are the cue names a voice of that engine is spoken with — computed by the rule a run is taught by (`spokenCueNames`, beside `voiceCuesBlock`: `engine.cues` when its instructions for one of its voices are non-empty, else `[]`), so OmniVoice, which declares 13 tags but teaches none to a conversation voice, says `[]`; an instructions throw is the engine's `error`, never `cues: []`. **`settings`** (067 FR-006): what Settings → Voice speaks with, `{ engine, engineLabel, voice: { id, label } \| null, cues, error? }` — the global engine's listed `default` (null for an engine with no list), its cues as the global run is taught, `error` when it is not installed or its list fails. `usage` (conversations per voice — one scan of BOS's and installed items' conversations; an unreadable one fails the count) is for Settings only, 403 to an app. A clone listed from core's record carries its name, `cloned` and its **`reference`** — the VFS path it was made from — but the reference is answered only to Settings and to the app that cloned it: another app sees the clone as a voice it can pick, never where in the user's files it came from (`voice` alone never makes the VFS readable, C-8) |
| `GET /api/voice/voices/settings` | `{ settings }` alone — for an app that needs only that (each engine's list may take 5 s) |
| `POST /api/voice/voices` | `{ engine, label, transcript, audio: { path } \| { path, bytes, mimeType? } }` — bytes (≤ 10 MB, `.wav .mp3 .flac .ogg .webm`) are written to the VFS path FIRST (C-5), then the path is read and the bytes handed to `createVoice`; the engine's refusal is answered word for word |
| `DELETE /api/voice/voices/[engine]/[id]` | through `deleteVoice`; Settings may delete any cloned voice, an app only one it cloned (C-9) — refused without naming who did clone it. Conversations using it are not edited — they fail, named, until given another |

The **clone record** — `<canonical data>/voice/cloned-voices.json`, `{ version: 1,
voices: [{ engine, id, label, reference, createdBy, createdAt }] }`
(`clone-record.ts`) — is what only core knows: the reference path (the engine got
bytes), the name given (higgs lists its voices by id) and who made it — the one rule
(`clonedBy`) for which clone an app may delete and whose reference it is shown. Canonical,
written atomically under the file lock (`withLock`), a damaged record is an error.

**Apps.** `__bos.voice.listVoices(engine?)`, `getConversationVoice(id)`,
`setConversationVoice(id, voice | null)`, `createVoice({ engine, label, transcript,
audio: { path, bytes?, mimeType? } })` (bytes as an ArrayBuffer, typed array or
Blob), `deleteVoice(engine, id)`, `preview(voice, text)`, `speak({ conversationId,
messageId })` (061 FR-018, below), `getSettingsVoice()` (067),
`record({ maxSeconds })` and `stopRecording()` (067, below), `transcribe(audio)` (066 FR-018, above) — each through the voice broker as the app
(`x-bos-app`, URLs through `confineUrl`). All need `voice`; `createVoice` also needs
`fs:read`, and with `bytes` `fs:write` (C-8) — `voice` alone never makes the VFS
readable or writable.

**Preview (FR-015).** `preview(voice, text)` is not a run: the broker hands the
desktop speaker a speak request with `claimId: null` (nothing on the server waits on
it), a `preview:<uuid>` run id and a source that has said one finished message
(`preview-source.ts`, the one shape Settings → Voice's Preview uses too, 070). So
it waits behind whatever is speaking, is spoken by the voice's own engine and
segmented by its vocabulary, and is the app's speech for `stop()` and `onState`.
It is spoken whatever the voice output switch says (066 FR-015, amended
2026-10-24: that switch decides whether conversations are spoken; a preview is the
user asking to hear a voice), and its text is a sample, at most 300 characters.

**A reply spoken again (061 FR-018 – FR-021).** `speak({ conversationId, messageId })`
names a reply already stored in one of the app's OWN conversations — never text: the
broker reads it through `GET /api/assistant/conversations/<id>/messages` and the
conversation's voice through `…/voice`, both as the app (`x-bos-app`), so the
conversation route's owner check is the one gate and another owner's conversation is
refused with its message (`storedReplyRequest`, `voice-library.ts`). A message that is
absent, not the assistant's, or empty is refused by name before anything is queued.
The request is `messageSource({ id, text, cues })` — the stored text with the cues its
run separated from it, under the message's REAL id, so `onState`'s `messageId` and
`failedMessageId` name it — with a fresh `replay:<uuid>` run id (the controller keeps
message state per job, so a reply its run spoke is spoken again), the conversation's
voice (else the global one), `claimId: null` and no `speak` override: the user's
*Speak* setting reads it as it read the reply's run. Like a preview it waits its turn
(C-2) and is spoken whatever the voice output switch says. An app that wants its own
speech to give way calls `stop()` first — role-play's Play does.

**Recording for an app** (067 FR-007, FR-007a, C-3). An app's frame cannot use the
microphone — it has no `allow`, and an opaque origin gets no `getUserMedia` — and is
never given it: `__bos.voice.record({ maxSeconds })` has **BOS** record in its own page
and answer `{ audio: ArrayBuffer (WAV), mimeType: "audio/wav", durationMs }`; the app
saves and clones it with `createVoice({ audio: { path, bytes: audio } })`. `voice`
alone (`record` reads and writes no file). The pieces, one of each:

- **`openMicrophone(constraints)`** (`client/microphone.ts`) — THE way the parent opens
  the mic (Settings' recorder, `useVoice`'s four sites, app recording). Every failure is
  named: no `navigator.mediaDevices` → `MicrophoneUnavailableError` *… it is not a secure
  context (served over plain HTTP from <origin>) — the microphone needs HTTPS or
  localhost*; `NotAllowedError`/`SecurityError` → `MicrophoneRefusedError`;
  `NotFoundError`, `OverconstrainedError`, `NotReadableError` →
  `MicrophoneUnavailableError` saying which. `useVoice` shows the named error's words,
  not "Microphone error: Cannot read properties of undefined".
- **`startReferenceRecording()`** (`client/reference-recorder.ts`) — THE recorder:
  mono PCM at **48 kHz** (so 60 s ≈ 5.8 MB always fits the 10 MB reference limit),
  encoded by `encodeWAV`, with its `durationMs` and `peak`. Settings' clone dialog and
  app recording both use it.
- **`appRecording()`** (`client/app-recording.ts`) — one app recording per desktop.
  `maxSeconds` an integer 1–60 (`RecordingRequestError`); another app recording →
  `RecordingBusyError` naming it; under 1 s, or a peak below 1/1000 (a muted input) →
  `RecordingEmptyError` (*the recording has no sound*); its window closing →
  `RecordingCancelledError`, the mic released. It ends at `maxSeconds`, or at
  `stopRecording()` / the pill's Stop with what was recorded.
- **The pill** (`components/desktop/AppRecordingIndicator.tsx`) — first in the
  Topbar's right cluster while BOS records: *Recording for <App> · m:ss* and **Stop**.
  The app's name is the installed manifest's, passed by `IframeApp` — never a string
  the frame supplies. Rendered only while recording, so the server render and the
  first client render agree.

The app's promise rejects with `err.name` set to the error's class name (A-8: every
broker reply now carries `errorName`, [assistant broker](../assistant/assistant-broker.md)).
In a BOS served over plain HTTP from another host, record is refused, named — as
Settings' Record and voice input are there (O-4).

**Settings → Voice** lists the active engine's voices with their reference and use,
**Clone a voice…** where the engine can (path, Upload, or a mic Record encoded by
`client/wav.ts`), **Delete** on a clone where the engine can, confirming with the
count when conversations use it.

**A clone's transcript, transcribed** (066 FR-016 – FR-019). The recording picked in
the clone dialog — an upload, a finished recording, or a path in Files when the path
field is left — is transcribed into *What is said in it* unless the user typed into
it. The rule is a pure reducer, `client/transcript-autofill.ts` (the field is the
user's while it holds their text; only the latest pick's answer is used; typing over
a running transcription wins), driven by `useTranscriptAutofill`: *Transcribing…*
while it runs, `Could not transcribe: <reason>` under the field on a failure, nothing
when speech recognition is not configured; Clone never waits for it. Role Play's
dialog has the same rule in its own module.

There is **one** way BOS transcribes: `POST /api/voice/stt` → `transcribeClip`
(`src/lib/voice/transcribe.ts`), for dictation, Settings and apps. Speech recognition
is **configured** when the STT URL, trimmed, is not empty (`sttConfigured`) — the URL
has a default, so a BOS that never saved one asks `http://localhost:8082`, and a
server that does not answer there is a failure, not "not configured". The route takes
multipart `audio` (bytes) or `path` (a recording in Files of a reference type, ≤ 10 MB,
read in the caller's feature scope) and answers `{ transcript }`, or `{ error, name }`:
400/404/413 `TranscribeRefusedError`, 503 `SttNotConfiguredError` (before any file is
read or server asked), 502 `SttServerError` — the server's status and body, or its URL
and why it was not reached. The browser's one client is `client/transcribe.ts`
(`transcribeRequest`, keeping the error's `name`).

Apps: `__bos.voice.transcribe(audio)` — `{ bytes, mimeType? }` (an ArrayBuffer, typed
array or Blob) or `{ path }` → `{ text }`, through the voice broker as the app. `voice`
for bytes; a path also needs `fs:read` (C-8's rule, as `createVoice`). It rejects with
`err.name === "SttNotConfiguredError"` when there is no STT URL — an app shows nothing
then — and is absent on an older BOS, so an app feature-detects it
(`tests/voice/stt-route.test.ts`, `tests/apps/voice-broker-transcribe.test.ts`). **The Assistant's Voice options** popover begins
with **This conversation**: every listed voice of every listing engine (engines with
no list are not offered, O-5), the voice's params as controls, and the clear entry —
*Settings → Voice (<engine> · <voice>)*, drawn from the library's `settings`
(`settingsVoiceText`, 067 A-7), never derived in the browser.

## The agent's face

A voice engine may declare a **surface** — a URL BOS hosts in the presence window:

```ts
surface?: { url: string; label?: string }
```

The surface URL must name the standard page of an installed static app,
for example `/apps/live-avatar/`. When a Presence window opens,
`POST /api/voice/presence` resolves that page from the registered engine
and installed app index before starting the engine session. Launch parameters
cannot choose the frame URL. The window uses BOS's installed-app iframe and
broker, with autoplay delegated for the receive-only media stream.
Marketplace pages retain the opaque-origin sandbox. The Live Avatar app's
session and WebRTC offer calls require its own `plugin` capability grant.

That is the whole extension point. BOS knows nothing about avatars, WebRTC or
AVTR‑1; `live-avatar` is a plugin whose surface page holds the peer connection and
receives audio + video straight from its server. The presence provider is chosen
independently of `ttsProvider`, because an embodied engine works as an **audio
sink**: it renders whatever another engine synthesized (see 033 §7), so you can
keep OmniVoice as the voice and still have a face.

Lifecycle — BOS drives it, the surface only reports:

| direction | message | meaning |
| --- | --- | --- |
| surface → BOS | `bos-surface-ready` | loaded |
| BOS → surface | `bos-surface-connect` | start now (there is no Connect button) |
| surface → BOS | `bos-surface-aspect` `{ratio}` | intrinsic video shape → window geometry |
| surface → BOS | `bos-surface-playing` / `-stopped` | media really is rendering |
| surface → BOS | `bos-surface-error` `{message}` | give up; BOS shows it and offers audio‑only |
| BOS → surface | `bos-surface-speaking` `{speaking}` | the agent started/stopped talking |

The window is sized from the reported ratio: height is 25% of the viewport, width
follows the aspect, positioned in the upper‑left quadrant offset from the corner.
Until the first frame arrives BOS uses a square guess, then snaps.

### The presence lease — why a socket is not evidence

An engine's audio sink **swallows** every utterance: the TTS route hands it the
audio and withholds the data URL so the browser doesn't speak it twice. That is
only correct while the sink is genuinely rendering.

It used to be gated on `isSinkActive()` alone, which for `live-avatar` meant "my
WebSocket is open". Closing the avatar's window didn't close that socket, so every
reply went to a face nobody could see — **a silent assistant with no error**.

So liveness is a lease (`src/lib/voice/presence.ts`) that the presence window
renews while its surface reports it is playing, and which expires on its own.
`findActiveAudioSink()` requires both `isSinkActive()` and a live lease for any
engine that has a surface. If the window closes, the media never starts, or the tab
dies, nothing renews it and audio comes back to the browser with no user action.

"Remember to disconnect" is not a fix for this class of bug: liveness has to be
something the renderer keeps proving.

### Session ownership

The engine session belongs to the presence window, not the microphone
(033 §8, amended). `POST /api/voice/presence` with `state: "open"` starts it and
`"closed"` ends it — which is what makes an engine drop its connection. Driving it
from the mic was wrong both ways: deactivating the mic tore down a live avatar, and
closing the avatar left its socket up. The browser no longer holds a session id at
all; the server resolves it from the lease.
