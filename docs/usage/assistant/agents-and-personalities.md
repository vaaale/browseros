# Agents & personalities

The assistant's personality is defined by an **agent**. There is a single concept
of an "agent" in BOS. **Each conversation has its own agent** — that's what gives
that chat its personality. The same agents are also the specialists the assistant
**delegates** work to, and different conversations (even open at the same time) can
run different agents independently. There is no single global "active agent".

---

## Choosing a conversation's agent

- In the **chat header**, the **agent selector** shows and sets **this
  conversation's** agent.
- The conversation list groups chats by agent; the **"+"** in an agent's section
  starts a new conversation with that agent.
- A brand‑new/blank conversation starts on the default **Assistant** agent until
  you pick another.

---

## What ships out of the box

| Agent | Type | Role |
|---|---|---|
| **Assistant** | Local | The default main‑chat personality. |
| **Researcher** | Local | Gathers info from the web and summarizes. |
| **File Organizer** | Local | Tidies and organizes your files. |
| **Writer** | Local | Drafts and edits documents. |
| **Planner** | Local | Breaks a task into a plan with acceptance criteria. |
| **Developer** | Claude | Builds apps and modifies BOS's own code. |

"**Local**" agents run on your configured AI provider. "**Claude**" agents run
Claude Code and are used for development. See
[Delegation & sub‑agents](delegation-and-sub-agents.md).

---

## Editing and creating agents

In **Settings → Agents** you can:

- **Edit an agent's instructions** (its system prompt / personality).
- **Create a new agent.**

The assistant can also do these for you ("create a friendly tutor agent"). Every agent's instructions are composed with BOS's always‑on core
policy and the current skills index, so even a custom personality still follows
the OS's safety rules and can use skills.

---

## Every agent, for what it is

The list in **Settings → Agents** shows **every** agent — including ones the
chat's agent selector never offers. A chip on each row says what it is:

| Chip | Meaning |
|---|---|
| **Active** | The default agent — the one a new conversation starts on. |
| **Delegate‑only** | Not offered in the agent selector, but the assistant can delegate work to it. |
| *The item's name* | It came with an installed item (see below). |
| **Item removed** | Its item was uninstalled, but you had edited this agent, so BOS kept it. |

Selecting an agent shows two rows above its name:

- **Visibility** — **Picker** (offered in the agent selector, and can be delegated
  to), **Delegate‑only** (can be delegated to, not offered in the selector), or
  **Item only** (neither — it runs only in its item's own conversations).
- **Tool discovery** — **On**, or **Off**: the agent is not offered `find_tools`
  and `find_agent`, and its prompt does not mention them.

Both come from the agent's own definition; Settings shows them but does not
change them.

If the list cannot be loaded, the page says so in red, with the cause, rather
than showing an empty list.

### Agents that come with an item

An installed item can bring agents of its own; they carry the item's name as a
chip. An agent whose visibility is **Item only** **belongs to its item**: the
item uses it in its own conversations, it is not offered in the agent selector,
and it cannot be delegated to. A note at the top of its details says so.

**What you allow it is yours.** An item's agent arrives with the item's own
choice of skills, tools and MCP servers. What you change on its **Skills**,
**Tools** and **MCP** tabs is marked **Yours** — hover the chip to see the
item's default — and is kept apart from the item's copy of the agent, so the
item's updates keep it: an update brings the item's new instructions and its
new defaults, and your changes stay on top. A line above each grid says what the
item ships.

An item's agent reaches **no** MCP server until you allow one — in its chats as
in the item's own code — so its MCP grid starts with nothing ticked. Your own
agents work the same way: see *Capabilities* below.

Only an edit of the agent's **instructions, name or description** (or its
*Include default prompt* switch) makes the next update ask you to keep yours or
take the item's version. Taking the item's version keeps what you allowed.

Uninstalling the item removes the agents it brought — **except ones you
edited**. An edited agent is kept, marked **Item removed**, and still runs only
in that item's conversations. The uninstall names the edited agents it kept.
What you allowed the item's agents goes with the item either way: install it
again and they start from the item's defaults. An update that drops an agent
removes it the same way.

An app can open this page for you: an item's app may have a button such as
**Open Settings → Agents**, which brings Settings forward at that agent's MCP
tab, the section tinted until you click it.

### Agents that come with a method pack

An agent from a method pack (such as spec‑kit's process agents) says which pack
it comes from. Editing it saves your change as a **customisation of that pack**:
the pack keeps receiving its own updates for everything you did not change.

---

## Capabilities (skills, MCP, tools)

Each agent has exactly the **skills**, **MCP servers** and **tools** checked for it
in **Settings → Agents** (pick the agent, then check what it may use on its
**Skills**, **Tools** and **MCP** tabs). **Nothing checked means none** — for every
tab and every agent, yours and an installed app's alike. A new agent starts with
every tool and with no skills and no MCP servers; check the ones it should use.

- **Skills** — only the agent's allowed skills appear in its skills index. An
  installed app's skills are one group: tick the group to give the agent all of
  that app's skills, including ones a later version adds.
- **MCP servers** — only the allowed servers' tools are exposed to the agent.
- **Tools** — the agent's sub‑agent tools (used when it is delegated to).
- **Methods** — spec methods (spec-kit, BMAD, OpenSpec) the agent has in every
  chat. A method's skills are never listed one by one: an agent working in a spec
  store or project bound to a method — Build Studio's chat, wherever you have
  selected — gets that method automatically. Tick one here only for an agent that
  uses a method elsewhere.

This lets you give a focused agent (e.g. a spec‑authoring agent) exactly the
capabilities it needs. The right‑hand **Tools / Skills / MCP** panel in the chat
reflects the current conversation's agent's scoped skills and MCP.

---

## How the personality is assembled

When you chat, the assistant's full instructions are composed from:

1. **Core policy** — the non‑negotiable BOS operating rules (delegation,
   Claude‑for‑development, the feature‑branch rule, memory guidance, …).
2. **This conversation's agent** personality.
3. Your **memory** snapshot (user profile + agent notes).
4. A **skills index** (names + when‑to‑use; full skill bodies are loaded on
   demand), filtered to the agent's allowed skills (see Capabilities above).

You can ask the assistant to show its current composed instructions, or to rewrite
its own (this conversation's agent's) instructions, with its built‑in tools.
