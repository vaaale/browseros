# Tutorial: Using the Marketplace

The **Marketplace** app lets you extend BOS with apps, skills, and spec templates published in external git repositories. Once a marketplace is registered, its contents appear in a browsable catalogue — you can search, preview, and install individual items with a single click.

This tutorial walks through adding two real marketplaces, filtering the catalogue, and installing an app and a skill.

---

## What is a Marketplace?

A marketplace is a git repository that follows one of three recognised formats:

| Format | Used by | What it ships |
|---|---|---|
| **BOS native** (`marketplace.json` at root) | `vaaale/bos-marketplace` | Apps, specs |
| **Claude skills** (`skills_index.json` at root) | `ericgandrade/claude-superskills` | Skills |
| **Claude Code plugin marketplace** (`.claude-plugin/marketplace.json`) | `anthropics/skills`, `obra/superpowers` | Skills |

BOS detects the format automatically when you add the URL — no manual configuration needed.

In the Claude Code plugin format, a plugin may list its skills explicitly
(`plugins[].skills[]`) or omit the list entirely — the standard convention, used
by most published plugins — in which case BOS discovers every
`<source>/skills/<name>/SKILL.md` under the plugin's source directory
automatically.

The catalogue BOS builds from a Claude-format repository is checked exactly as a
native `marketplace.json` is: an add is refused, with the reason, when it would
list a skill whose name is not a valid id (one starting with a dot, say) or an
explicit `skills[]` path that leads outside the repository. A damaged
`skills_index.json` or `.claude-plugin/marketplace.json` fails the add naming the
file.

---

## 1. Open the Marketplace app

Click the **Marketplace** icon in the dock (the grid/shop icon), or ask the assistant:

> *"Open the Marketplace app."*

The app opens empty, ready to accept its first marketplace URL.

![Marketplace app — empty state](../../assets/marketplace/01-marketplace-open.png)

The window has two panes. On the left is a **Sources** sidebar listing everywhere
your content can come from: an **All** entry, then **your own marketplaces**, each
marked *(yours)* — anything you or the assistant builds lands in one of them — and
then one entry per marketplace you add here, each with the number of items it
currently offers. You add and remove your own marketplaces in
[Settings → Repositories](../settings/repositories.md#your-marketplaces); a fresh
BOS may have none until you add one. On the
right is the catalogue itself, grouped into one section per source.

---

## 2. Add the BOS Marketplace

The BOS Marketplace ships ready-to-install apps and adoptable spec templates maintained by the BOS team.

Paste the following URL into the **"Add marketplace by git URL"** field at the top:

```
https://github.com/vaaale/bos-marketplace.git
```

![Entering the BOS Marketplace URL](../../assets/marketplace/02-add-bos-marketplace-url.png)

Press **Enter** or click **Add**. BOS clones the repository and reads its manifest — this takes a few seconds. Once done, the marketplace section expands with all of its items:

> **Note:** Use the repository's public URL. A URL that carries credentials
> (`https://user:token@host/…`) is refused: BOS would have to store the token in
> plain text and show it in the Marketplace. Private marketplaces are not
> supported yet.

> **Note:** A marketplace is someone else's repository, so BOS refuses one that
> holds **symbolic links leading outside it** — they would let its items read
> other files on the machine. The error names each such link. The same check runs
> on every **Sync**: an update that adds such a link is not applied.

![BOS Marketplace added — items visible](../../assets/marketplace/03-bos-marketplace-added.png)

Each item shows one or more type badges:
- `spec` — an adoptable spec template. Adopting it makes your own copy as a new app in one of your marketplaces, under its heading in Build Studio
- `app` — a pre-built sandboxed app
- `skill` — an assistant skill
- `service`, `plugin`, `voice engine`, `integration` — code that runs inside BOS itself. Installing one from a marketplace asks for your consent first (see [step 7](#7-items-that-run-code-inside-bos))

---

## 3. Add the Anthropic Skills Marketplace

The Anthropic agent-skills repository publishes a curated set of skills for document processing, design, and more.

Paste this URL and press **Enter** or click **Add**:

```
https://github.com/anthropics/skills.git
```

![Entering the Anthropic Skills URL](../../assets/marketplace/04-add-anthropic-url.png)

After the clone completes, BOS detects the Anthropic format automatically and converts it into a browsable catalogue. Both marketplaces are now listed:

![Both marketplaces registered](../../assets/marketplace/05-anthropic-added.png)

Items already installed in your BOS instance are highlighted with a green **✓ installed** badge and a tinted card border, so you can see at a glance what you already have.

---

## 4. Narrow things down

There are two ways to cut down what you're looking at, and they work together.

**Pick a source.** Click any entry in the left sidebar to show only that source's
items — handy once you've added a skill collection with dozens of them. Click
**All** to go back to everything. The number beside each entry tells you how many
items it currently has, so you can see where something is before you click.

**Collapse what you're not using.** Click a section's header in the right pane to
fold its items away; click again to unfold. The header stays put, so its **Sync**
and **Remove** buttons are always within reach. Sections start expanded, and
picking a source in the sidebar always expands it.

**Filter by text.** The **Filter items…** field narrows the list in real time. It matches against item names, descriptions, and tags.

For example, type `timer` to instantly find Pomodoro:

![Search filter showing only the Pomodoro app](../../assets/marketplace/06-search-filter.png)

The filter hides entire sections when none of their items match, and the sidebar counts follow it — clear the field to return to the full catalogue. Text filtering and source selection combine, so you can search within one source.

Some useful searches to try:

| Query | Finds |
|---|---|
| `timer` | Pomodoro focus timer |
| `pdf` | PDF document skill |
| `design` | Design-related skills and apps |
| `spec` | Items that ship a spec template |

---

## 5. Install a skill

Skills extend the assistant — once installed, the assistant can invoke them automatically when the situation matches.

Scroll to any **skill** item (green `skill` badge) and click **Install**:

![About to install a skill](../../assets/marketplace/07-before-install-skill.png)

BOS installs the entire skill folder straight from the marketplace clone — the `SKILL.md` instruction file, any `scripts/`, and all `references/`; nothing is copied. A confirmation notice appears at the top and the item card gains a **✓ installed** badge:

![Skill installed — badge visible](../../assets/marketplace/08-skill-installed.png)

The skill is available to the assistant immediately; no restart needed.

> **Tip:** To see your installed skills, open **Settings → Skills**.

---

## 6. Install an app

Apps from the marketplace run in an isolated sandbox so they can't access BOS internals directly. Each app communicates with BOS only through the capability broker.

Scroll to any **app** item (blue `app` badge) and click **Install**. An item that bundles several things — say an app and the service it needs — installs all of them with that one click:

![About to install an app](../../assets/marketplace/09-before-install-app.png)

BOS installs the app straight from the marketplace clone — nothing is copied. A notice confirms the install and the app appears on your desktop immediately — no browser refresh needed:

![App installed — confirmation notice](../../assets/marketplace/10-app-installed.png)

Click the new icon on your desktop to launch it.

If the app asks for **capabilities** — reading or writing your files, driving the
assistant, speaking aloud, and so on — installing it asks first, in a dialog
titled with the app's name and **"asks for access to BOS"**. It lists each
capability the app asks for and what it lets the app do:

- **Trust and install** installs the app and grants it those capabilities.
- **Cancel** installs nothing.

An app that asks for nothing installs without a dialog, and gets no
capabilities. Whatever you decide, you can grant or revoke any capability later
in [Settings → Apps](../apps/settings.md#capabilities). Apps from your own
marketplaces — the ones marked *(yours)* — get what they ask for without a
dialog.

Once everything an item offers is installed, its button reads **Reinstall**.

---

## 7. Items that run code inside BOS

An app runs in its sandbox, but a **plugin** or a **service** is server code: it
runs inside your BOS process with the same access BOS has — your files, your
settings, your model provider. So installing an item that ships one from a
marketplace asks first, in a dialog titled with the item's name and **"runs code
inside BOS"** — for example *Live Avatar runs code inside BOS*. It says what the
item ships (a plugin, a service, or both) and which marketplace it comes from. If
the item has an app that asks for capabilities, the same dialog lists them too
(see [step 6](#6-install-an-app)), and **Trust and install** grants them.

If the item's plugin uses your **embeddings model**, the dialog says so in one
more sentence: *It also sends text to your embeddings model (Settings → AI
Provider) — on a paid provider, that is billed to you.* If it calls your **MCP
servers**, likewise: *It also calls MCP servers you configured (Settings → MCP
Servers), as its own agents — which servers each may reach is yours to allow in
Settings → Agents.*

- **Trust and install** installs it. BOS remembers your answer for that item, so
  a **Reinstall** does not ask again.
- **Cancel** installs nothing.

Install it only if you trust its source. Items in your own marketplaces — the ones
marked *(yours)* — never ask.

Uninstalling the item forgets your answer — and removes the capabilities its app
was granted — so installing it again later asks again.

---

## 8. Uninstall an item

An installed item's card has an **Uninstall** button. It opens the same dialog
as **Settings → Apps**: it says what goes — the item's app, its plugin and its
hook sets, its service, its method pack, and the agents it brought, except agents
you edited, which are kept — and, if the item has stored data, offers to delete
that too. That box is off by default: left unticked, the data stays and a
reinstall picks it up again; ticked, the data is deleted, which cannot be
undone.

When it is done, a notice says the item was uninstalled and names any edited
agents it kept. Anything that did not shut down cleanly is reported in red.

---

## 9. Keep marketplaces up to date

Marketplace repositories are updated independently by their authors. To pull the latest items:

1. Find the marketplace section header.
2. Click **Sync**.

BOS runs `git pull` on the cloned repo and refreshes the catalogue. Any newly published items appear instantly; the **✓ installed** badges on items you've already installed are preserved.

Items you installed from that marketplace are updated by the same sync — there is
nothing to reinstall — and their new code runs at once. That is why a sync that
would change the code of an installed plugin or service asks first, in a dialog
titled with the marketplace's name and **"updates code that runs inside BOS"**,
which names the items it changes. If an update starts using your embeddings
model or your MCP servers, the dialog names that item too — *Role Play now also
sends text to your embeddings model …* An update whose declaration BOS does not understand is not
applied; the sync stops with an error naming the file.

- **Trust and update** applies the version described in the prompt. A newer
  version requires another sync. If the approved version becomes unavailable,
  Marketplace asks you to review the current update.
- **Cancel** keeps the version you have; nothing from that marketplace is
  updated.

If an item's new plugin code fails to load, the notice says so and points you to
**Settings → Hooks**, where the item is listed as **Failed** with the cause.

---

## 10. Remove a marketplace

Click **Remove** on any marketplace header to unregister it. BOS deletes the local clone and hides its items from the catalogue.

> **Note:** Your installed items run from the marketplace's clone, so BOS will not remove a marketplace you still have items installed from — it names them instead. Uninstall them first.

---

## 11. Moving an app to another of your marketplaces

When you have more than one marketplace of your own, every item in them has a
**Move to…** button. Use it to move an app from, say, your personal marketplace to
the one you share with your team.

1. Click **Move to…** on the item.
2. Pick the marketplace to move it to. The dialog says what will happen — and
   whether the target pushes to its remote automatically — or why the move is not
   possible right now.
3. Click **Move**.

You can also ask the assistant — *"Move Recipes to my team marketplace."* It shows
the same information on a card in the chat, and nothing happens until you press
**Move** there.

What a move does, in order: uninstalls the app (if it was installed), copies it
byte for byte into the other marketplace together with its catalogue entry,
commits it there, removes it from the old one and commits that, installs it again
from its new home, and pushes each marketplace that pushes automatically. **Its
data stays** — your notes, settings and stored files are untouched.

Two things to know:

- **A move commits directly** to both marketplaces' checked-out branches —
  normally their default branches. It is the one change to your marketplaces that
  does **not** go through a feature branch, because it changes no code. A
  marketplace without automatic push keeps the commit locally until you push it
  in Settings → Repositories.
- **It is refused while the app has an open feature branch**, because that
  branch's work was made against the old location — promote or discard it first.
  It is also refused if the other marketplace already has an app with that id.

If a step fails, the move stops there and tells you which step it was and where
the app is now (for example, already in the new marketplace and still in the old
one). Nothing is undone behind your back.

---

## Summary

| Task | How |
|---|---|
| Add a marketplace | Paste the git URL into the top field, press Enter |
| Browse items | Scroll, or use the filter field to search by name / tag |
| Install a skill | Click **Install** on any `skill` item |
| Install an app | Click **Install** on any `app` item |
| Install an item that runs code inside BOS, or an app that asks for capabilities | Click **Install**, then **Trust and install** if you trust its source |
| Uninstall an item | Click **Uninstall** on its card, and choose whether to delete its data |
| Adopt a spec template | Click **Adopt spec** on any `spec` item. Build Studio opens and asks you to name a feature branch (if none is active); if you have several marketplaces, it also asks which one; the copy then appears under that marketplace's heading |
| Move one of your apps | Click **Move to…** on it, pick another of your marketplaces, click **Move** — or ask the assistant |
| Update a marketplace | Click **Sync** in its section header |
| Remove a marketplace | Click **Remove** in its section header (your own marketplaces are removed in Settings → Repositories) |
