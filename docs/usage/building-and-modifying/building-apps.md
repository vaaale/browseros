# Building apps

One of the most powerful things you can do in BOS is ask the assistant to **build
a new app**. It generates the app, installs it, and an icon appears on your
desktop.

> Building apps (and any coding) is done by the **Claude Developer** sub‑agent —
> never the local model. You'll need a working
> [Dev Harness](../settings/dev-harness.md).

---

## Just ask

> "Build me a pomodoro timer."

> "Make a small markdown notes app that saves to my files."

The assistant will (briefly) consider the best approach, delegate the build to the
Developer, and install the result. On install, the app gets a fitting icon and the
desktop refreshes so the icon shows up.

---

## What an app is

An installed app is a **self‑contained app** that runs in a window (in a sandboxed
frame). Two shapes are supported:

- **Simple** — a single self‑contained HTML page (all CSS/JS inline).
- **Project** — a multi‑file TypeScript/React project that BOS **bundles** at
  install time. Use this for anything non‑trivial (components, state, real UI).

An app can ship its own **images, fonts and other binary files** next to its code;
they are installed exactly as written. An app may hold at most **500 files**, each
at most **4 MiB**, and **32 MiB** in total. An install that goes over a limit is
refused with a message naming the file (or the total) — nothing is left out
silently.

Apps can call BOS's own same‑origin APIs (for example, to read and write your
files), so an app can integrate with the rest of the OS.

---

## Which marketplace it goes in

Every app you build lives in one of **your marketplaces** — git repositories of
your own apps, which you add in
[Settings → Repositories](../settings/repositories.md#your-marketplaces). Before
it builds, the assistant starts a feature branch for the app, and shows a card in
the chat to confirm it:

- **Changing an app you already have** — it goes where the app already lives. The
  card says which marketplace that is; there is nothing to choose.
- **A new app, one marketplace** — it goes there.
- **A new app, several marketplaces** — the card asks **Create it in** with one row
  per marketplace (and how many apps each holds). Pick one and create the branch.
  If you already said which in your request ("build it in my team marketplace"),
  that one is pre-selected.
- **No marketplace yet** — the card says so and points you to Settings →
  Repositories to add one first.

In Build Studio, right-click a marketplace's heading and choose **New app in
<marketplace>…** — the heading you chose is the answer.

An app's marketplace is fixed by where it lives. To put it somewhere else later,
**move** it — from the Marketplace app's **Move to…**, or by asking the assistant
(see [moving an app](../tutorials/marketplace.md#11-moving-an-app-to-another-of-your-marketplaces)).

---

## Preview before it goes live

When BOS runs under its **Supervisor** (live version control), a newly built app
is installed as a **preview** first. You can try it, then **Promote** it (make it
live) or **Discard** it from the version controls in the top bar. Outside the
Supervisor, apps install live immediately. See
[Live version control](../versions/live-version-control.md).

---

## Managing installed apps

From **Settings → Apps** (or by asking the assistant):

- **Uninstall** — remove the app; reinstall it from the Marketplace to get it back.
- **Purge** — delete its files permanently (only for apps you authored).

If an uninstall fails, or completes but hit a problem along the way (for example,
the app's background service could not be stopped), Settings → Apps says so in a
notice above the list.

Apps you build are **versioned** in the marketplace repository they live in, so they are
durable, portable content separate from the OS itself. Installing an app never
copies it: BOS records the install as a single link to wherever the app already
lives, so an app from a marketplace stays owned by that marketplace and updates
when you sync it.

---

## Tips

- Be specific about features, look, and whether it should save data.
- You can iterate: "make the timer's font bigger" or "add a reset button."
- Ask the assistant to **document** the app afterward and it'll add a page to the
  in‑OS [Docs](../apps/docs.md) hub.
