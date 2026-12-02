# Settings

The **Settings** app is where you configure BOS. It's organized into **tabs**,
one per configuration area. Apps and features can add their own tabs, and every
tab is automatically available to the assistant as configuration tools — so you
can change any setting yourself *or* just ask the assistant to do it.

Select a tab from the left sidebar; the panel on the right shows its options.

An installed app can **open Settings for you** at the page it needs — say, an
agent's MCP servers — when it asks you to allow something there. Settings comes
forward at that tab (or opens), and the part you were sent to is tinted until
you click it. An app needs no permission for this: it only shows you the page,
and changes nothing. Allowing anything stays your act.

---

## The tabs

| Tab | What you configure | Details |
|---|---|---|
| **Agents** | Every agent and what it is; edit instructions and capabilities, create new ones. | [Agents & personalities](../assistant/agents-and-personalities.md) |
| **Skills** | Browse and edit the assistant's skill library. | [Skills](../self-improvement/skills.md) |
| **Apps** | Uninstall or purge installed apps; grant their capabilities. | [below](#apps) |
| **Hooks** | The assistant's run pipeline: switch hooks on/off, reorder, configure; see what each does (prepares, provides, contributes, observes), where it applies and what last failed. | [Hooks](../settings/hooks.md) |
| **Services** | Background services from installed items: start/stop/configure/logs. | [Services](../settings/services.md) |
| **Logs** | The one time-ordered timeline of everything BOS did, plus what gets recorded. | [Logs](../settings/logs.md) |
| **Appearance** | Wallpaper, fit, and accent color. | [Appearance](../settings/appearance.md) |
| **AI Provider** | Provider, model, API key, token limits. | [AI Provider](../settings/ai-provider.md) |
| **Data Isolation** | How a previewed BOS version's data is isolated. | [Data isolation](../settings/data-isolation.md) |
| **Versions** | Preview/promote/stop BOS versions. | [Live version control](../versions/live-version-control.md) |
| **Dev Harness** | How Claude Code runs for development tasks. | [Dev Harness](../settings/dev-harness.md) |
| **Browser Automation** | Let the assistant drive a real browser. | [Browser automation](../settings/browser-automation.md) |
| **Voice** | Microphone, speech engine, what is read aloud — and the engine's voices: list, clone, delete. | [below](#voice) |

---

## Apps

The **Apps** tab manages apps that were installed at runtime (built‑in apps can't
be removed). Installed items with no window of their own — a voice engine, an
integration — are listed beneath them under **Plugins**, and uninstall the same
way.

- **Uninstall** — removes the item completely. BOS asks first, in a dialog that
  says what goes — whichever of these the item installed: its app, its plugin and
  its hook sets, its service, its method pack, and the agents it brought, except
  agents you edited, which are kept. If the item has stored data of its own, the
  dialog also offers to delete it — **Also delete Timer's data**, for an item
  called Timer. It is off by default: left unticked, the data stays and a
  reinstall picks it up again; ticked, the data is deleted, which cannot be
  undone. To get the item back, install it again from the **Marketplace**.
  Afterwards the page reports anything that did not go cleanly, and names the
  edited agents it kept.
- **Purge** — additionally **deletes the app's files**. Only offered for apps you
  authored yourself; a marketplace app's files belong to its marketplace, so
  there is nothing for BOS to delete (remove the marketplace instead).

The Marketplace's **Uninstall** button opens the same dialog.

Each of these is also available to the assistant as a tool, so you can say
"uninstall the timer app" or "purge it for good."

### Capabilities

The shield button on an app's row opens its **capability grants** — what the app
may do through BOS, such as reading your files or sending notifications. Only
the checked ones are available to the app, and you can change them at any time.

An app says which capabilities it needs, but saying so grants nothing by itself.
Your own apps get what they ask for when they are installed. An app from another
marketplace gets them only if you confirm the install dialog that lists them
([Marketplace](../tutorials/marketplace.md#6-install-an-app)); otherwise it
starts with none. Uninstalling an app removes its grants, so a reinstall asks
again.

Three capabilities are offered only to an app that declares it needs them:

- **Assistant** — drive the BOS assistant: start runs, and see the assistant's
  replies for the runs the app starts.
- **Talk to its own plugin** — call its own item's plugin and receive that
  plugin's live events — never another item's. It does not switch the item's
  hooks on or off; that is [Settings → Hooks](../settings/hooks.md).
- **Speak aloud** — have BOS speak the replies of runs the app starts, with your
  voice settings, and switch voice output on or off (the same switch as the
  speaker button in the Assistant). Its speech waits for anything already being
  spoken, and stops when you talk over it or turn the speaker off. It may also
  give its own chats a voice of their own, list the engines' voices, and delete
  a voice it cloned. **Cloning** a voice also needs **Read files** — the
  reference recording is read from your files — and, when the app hands over a
  recording of its own, **Write files** too, because it is saved there first.
  Speak aloud alone never lets an app read or write your files.

### What an item's plugin uses

Some items declare that their plugin uses something of yours beyond running —
today, your **embeddings model** (Settings → AI Provider → Embeddings), which an
item such as Role Play uses to find related passages, and your **MCP servers**
(Settings → MCP Servers), which it calls as its own agents — each of those
agents reaches only the servers you tick for it in **Settings → Agents**, and
none until you do. This is shown, not switched: there is no checkbox, because
the item declared it and you agreed to it when you installed it. To stop it,
uninstall the item.

- For an **app**, the shield panel ends with **Its plugin also uses** and one
  line per use — *Embeddings — sends text to your embeddings model (Settings → AI
  Provider) to find related passages. Declared by the item; uninstall it to
  stop.* — *MCP servers — calls servers you configured, as its own agents; each
  agent's servers are allowed in Settings → Agents. Declared by the item;
  uninstall it to stop.*
- For a **plugin** with no window of its own, its row under **Plugins** carries
  an **embeddings** or **mcp** chip beside **plugin**; hover it for the same
  sentence.

An item may also give **its own agents tools** of its own — a character
designer's sheet editor, say. Such a tool is listed, under its item's group, in
**Settings → Agents → *that item's agent* → Tools** only: it works only for that
item's agents, in that item's own conversations, so it is not offered on any
other agent. Settings → Tools labels its group **from item**.

---

## Voice

**Speech Synthesis** chooses the engine that speaks — and, for an engine that has
them, lists its **Voices**: each one by name, the engine's **default**, a cloned
voice with the file it was made from (*cloned · /Characters/Mira/voice.wav*), and how
many conversations use it.

- **Clone a voice…** (only for an engine that can) — give it a name, a reference
  recording and what is said in it. The recording is a file in Files: type its path,
  or **Upload** one or **Record** one with the microphone — either is saved to that
  path first, so the recording stays with what it voices. If the engine refuses the
  recording (too short, a format it does not read) its own reason is shown.
  When **Speech Recognition** has an STT URL, the recording you pick is transcribed
  for you and fills *What is said in it* — *Transcribing…* shows while it runs. It
  never replaces what you typed; pick another recording and a transcription is
  replaced. If transcribing fails, the reason is shown under the field — type the
  transcript yourself and clone as usual. With no STT URL nothing is transcribed.
- **Delete** (only on a cloned voice, and only for an engine that can delete one
  as it is set up now — Higgs Audio can on its sglang-omni server, not on the older
  wrapper) — a voice that conversations still use asks first, saying how many.
  Those conversations are then not spoken until they are given another voice;
  nothing is spoken in a voice nobody chose.
- **Preview voice** speaks a sample in the chosen voice through the same speaker as
  every reply: if something is being spoken, the button says *Waiting to speak…* and
  the sample follows it. It plays even while spoken replies are off.

An engine that can **stream** (Higgs Audio on sglang-omni) starts speaking as soon as
the first audio arrives instead of after the whole sentence is made, and a reply's
sentences follow each other without gaps. Engines that cannot stream speak whole
sentences, as before.

An engine installed with an item (Higgs TTS) has its settings right under
**Speech Synthesis** when it is the selected engine — that is their only page; there
is no separate tab for it. An item that also works as an audio **sink** (Live Avatar,
which speaks whatever engine is selected) keeps its own tab.

An item's settings may clear a setting when you change another in the same save —
Higgs TTS clears its **Voice** when you change its **Server API**, because the other
server has other voices; the voice list then shows the new server's.

A list filled from a server — such as Higgs TTS's **Voice** — shows a saved choice the
server no longer lists as *“name (not in list)”*, greyed out, with the list
highlighted: speech in it will fail. Pick another, or the blank entry for the server's
default, and save.

A conversation is given one of these voices in the Assistant's **Voice options**
([Using the assistant](../assistant/using-the-assistant.md#talking-and-listening)),
or by the app it belongs to.

## A note on saving

Most tabs save as you edit. Secret values (like your **API key**) are **never**
shown back to you in plaintext — the field shows whether a key is set, not the key
itself.
