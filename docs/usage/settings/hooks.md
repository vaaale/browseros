# Settings → Hooks

The **Hooks** page is the assistant's run pipeline: pieces of BOS that take part
in assistant runs — rewriting the conversation before the model sees it,
adding to the system prompt, vetoing a tool call, or observing what happened
after a run. Each one is a **hook set**. BOS ships three:

- **Context Compaction** — compresses long conversation history so it fits the
  model's context window.
- **Memory System** — the assistant's long-term memory.
- **Self-Healing Triggers** — notices repeated tool failures and hard errors.

An installed item can bring hook sets of its own. They appear in the same list,
titled with the item's name and then the set's: **Item · Set**.

## The list

The left pane is the pipeline **in the order it runs**:

1. The **active** hook sets, in run order. Each has a drag grip.
2. Then the **inactive** ones. They have no grip: a hook set that is off takes
   no part in any run, so it has no place in the order.
3. Then any installed item whose plugin **failed to load**, as a row marked
   **Failed** (see [below](#an-item-whose-plugin-failed-to-load)).

Each row shows the set's name, its **Active** / **Inactive** badge, its
description, and a line saying where it runs: whose conversations (BOS's own,
an item's own, or any conversation) and which kinds of run (Chat, Named,
Ephemeral or Surface delegations, Headless). A set that only has settings and
background work reads *No run hooks · settings and background work only*.

A **red dot** beside the name means the set has failed since BOS started.
Select it to see what went wrong.

For each one you can:

- **Switch it on or off** — click the **Active** / **Inactive** badge on its row.
- **Reorder** — drag an active row onto another active row. Dragging only
  changes the order; it never switches a hook set on or off. To give an inactive
  set a place in the order, switch it on first.
- **See its details and configure it** — select a row; its details open on the
  right.

Context Compaction has no run hooks, so its place in the list makes no
difference: compaction always happens just before the model is called. Switching
it off here stops compaction, and so does its **Enabled** setting (in its
details, or on **Settings → Context Compaction**) — it runs only while both are on.

A switch you make sticks. The built-in hook sets are switched on once, the first
time BOS sees them, and never switched back on behind your back. An item's hook
sets are switched on when you install the item and added to the end of the run
order. One you switched off stays off — even if you uninstall the item and
install it again — and a reinstall or an update keeps the order you gave them.

## A hook set's details

Selecting a row shows, on the right:

- **Where it comes from** — *Built into BOS*, or *From the item* and the item's
  name (with an **Item** chip), its version, and the hooks it implements — or
  *no run hooks*.
- **What it does** — its hooks grouped by kind: **Prepares** (long work done
  before a reply, such as re-indexing a chat; the chip shows how long it may take,
  e.g. *prepareTurn · up to 5 min*, when the item asked for more than the usual
  15 seconds), **Provides** (something there is only one of — the system prompt,
  the compactor), **Contributes** and **Observes**. A set that prepares or
  provides can fail a reply when it fails; the others never do.
- **Applies to** — the **Conversations** it runs in (*BOS's own*, an item's
  own — shown with the item's name — or *Any*) and the **Runs** it takes part in
  (*Chat*, *Named delegation*, *Ephemeral delegation*, *Surface delegation*,
  *Headless*). Beneath them, a sentence says what it never reaches — for
  example *"Never runs in BOS's own conversations, in another item's, or in
  headless runs."* A
  built-in can give its own reason
  instead: Self-Healing Triggers never runs in headless runs, because the
  healing pipeline itself runs headless and must not trigger itself. Where a set
  applies is decided by the set itself; on this page you switch it on or off.
- **Last error** — the most recent time it failed: what failed (one of its hooks,
  or starting, stopping or configuring it), when — to the second, so you can find
  the same moment in [Logs](logs.md) — and the cause. It is kept until BOS
  restarts. An item update that loads new code for the set starts it afresh.
  When nothing has failed, it reads *No errors since BOS started.*
- **Settings** — its configuration, with a **Save** button. A built-in that is
  configured on a Settings page of its own says so here instead.

## An item whose plugin failed to load

An item's hook sets come from its plugin. When that plugin cannot load — when BOS
starts, or after an update — the item is listed at the bottom as **Failed**,
with nothing to switch on or off. Selecting it says when it failed (at start-up
or after an update) and the cause, and explains that nothing the plugin
registers — its routes, its settings, its hook sets — is available. The item's
app may still open, but whatever it asks of its plugin will fail.

The row goes away as soon as the plugin loads: BOS tries again each time it
starts, and whenever an update brings the item new code.

## When something goes wrong

- *"… settled after the run was stopped — it does not honour ctx.signal"* as a
  set's last error: you pressed **Stop** while one of its hooks was working, and
  the hook carried on instead of stopping. The reply stopped anyway; the item's
  author should make the hook stop when asked.

If a hook set cannot start when you switch it on — or fails to shut down when you
switch it off — the page says why, in red above the list, and the failure becomes
the set's **Last error**. A set that could not start stays off. A set that failed
to shut down is still switched off; the message tells you it did not stop
cleanly.

If the page cannot read its settings at all (for example, the file holding them
is damaged), it shows that error instead of an empty list, and nothing is
changed until it is fixed.
