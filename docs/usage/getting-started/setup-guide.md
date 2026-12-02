# Setup wizard

The first time you open a fresh BOS instance you land on a guided **setup wizard** instead
of the desktop. It walks you through the five things BOS needs to be *you*: an AI model to
think with, a coding agent to build with, a data-isolation strategy for safe self-modification,
your git remotes, and the marketplaces to pull apps and skills from.

![Setup wizard, step 1 — AI Provider](../../assets/setup-wizard-01-ai-provider.png)

> **Every step is optional.** You can skip the wizard entirely and configure any of this later
> from **Settings**. The only hard requirement is **step 1** — BOS cannot function without an
> AI provider, so the wizard will not let you advance until one is chosen.

The step indicator at the top tracks your progress through the five steps, and the footer's
**Back** / **Next →** buttons let you move freely. **Next** is disabled until the step's
requirement is met.

---

## Step 1 — AI Provider

This is the only mandatory step. Pick the provider that powers the assistant, the model it
uses, and the credentials.

![Step 1 — AI Provider](../../assets/setup-wizard-01-ai-provider.png)

| Field | What it is |
|---|---|
| **Provider** | One of: *Anthropic*, *OpenAI*, *OpenAI Codex*, *Local (OpenAI-compatible)*, or *OpenAI Responses API*. |
| **Model** | The model to use. Pre-filled with the provider's default; as soon as a key (or base URL) is present BOS fetches the live model list from the provider and offers it as a dropdown. |
| **Base URL** | Where the API lives. Pre-filled for local providers; leave blank for Anthropic/OpenAI to use their defaults. |
| **API key** | Required for cloud providers, optional for a local server. Stored server-side in `data/provider.json` and **never returned** by the API (reads show `hasApiKey`, not the key). |

Choosing a provider resets the model and base URL to that provider's defaults.

<details>
<summary>Provider quick-reference</summary>

| Provider | Model to use | Key |
|---|---|---|
| Anthropic | `claude-sonnet-4-6` (default) | `ANTHROPIC_API_KEY` |
| OpenAI | `gpt-4o` (default) | base URL + key in Settings |
| OpenAI Codex | `gpt-5-codex` (default) | base URL + key in Settings |
| Local (OpenAI-compatible) | e.g. a vLLM/Ollama model | base URL (`http://localhost:1234/v1`), key optional |
| OpenAI Responses API | `gpt-4o` (default) | base URL + key in Settings |

You can also seed the default key in `.env.local` so the field arrives pre-filled.
</details>

Configure later: **Settings → AI Provider**.

---

## Step 2 — Dev Harness

The **Dev Harness** is the autonomous coder the assistant delegates *development* work to —
building apps and modifying BOS itself. This step embeds the same panel you'll find in
Settings, so you can configure and **Save** it right here.

![Step 2 — Dev Harness, showing the Claude Code configuration panel](../../assets/setup-wizard-02-dev-harness.png)

- **Dev Harness** — pick **Claude Code** or **OpenCode**. Both rows keep their settings
  independently; switching harnesses never discards the other one's config.
- For **Claude Code** you set the **run mode** (e.g. *Local CLI (headless, recommended)*), an
  **auth method** (credential file, a named provider, Bedrock, Vertex, Azure, or a fully
  custom provider), and, for credential-file login, the **model**.
- A note reminds you that the harness runs with `--dangerously-skip-permissions`, so it's
  intended to be sandboxed (e.g. in Docker), and that BOS source edits run only in a
  feature-branch worktree.

**You can skip this step** and set it up later. Without a harness everything else in BOS still
works — you just lose self-modification.

Configure later: **Settings → Dev Harness**.

---

## Step 3 — Data Isolation

When BOS previews a live code change it tests it against an **isolated copy-on-write clone**
of your data, so a preview never touches your real files. This step chooses *how* that clone
is made. Only methods your filesystem actually supports are selectable, and the best one
available is pre-selected.

![Step 3 — Data Isolation, detected filesystem and available clone methods](../../assets/setup-wizard-03-data-isolation.png)

- **Detected filesystem** — BOS probes your data directory and reports what it found (e.g.
  data dir, filesystem type, and whether hardlinks, reflink, atomic rename, or ZFS/btrfs
  snapshots are available). Hit **Re-probe** to re-detect.
- **Auto** (default) — use the best method available on this filesystem.
- **Native snapshot (ZFS / btrfs)** — instant CoW on a dedicated dataset/subvolume.
- **Reflink (copy-on-write)** — instant block clone on btrfs / XFS-reflink / ZFS-with-cloning.
- **Hardlink farm** — cheap inode-sharing clone; relies on atomic writes to keep the base intact.
- **Full copy** — the universal floor; always works, but uses more time and space.

Configure later: **Settings → Data Isolation**.

---

## Step 4 — Repositories

Connect BOS to its upstream git repositories. **Everything on this step is optional.** Each
row is a URL plus a branch.

![Step 4 — Repositories, the three git remotes with their defaults](../../assets/setup-wizard-04-git-repos.png)

| Repository | Description |
|---|---|
| **BOS Source** | The BrowserOS codebase itself. |
| **BOS Central Specs** | The system spec store (replaces the local seed if a URL is given). Cloned here, during setup only — afterwards its remote is changed in **Settings → Repositories** (BOS specs → Show remotes). |

If you enter a URL but not a branch, the row flags it in amber asking you to fill one in.
These remotes drive live version control and self-modification.

**Your marketplaces** — where the apps you build live. Add as many as you like with
**Add marketplace**, each either **Clone** (a URL and an optional branch) or **Create
empty**, and each with an **Id** — its folder name, which cannot be changed later. Or add
none and skip it: BOS never creates a marketplace you did not ask for, and you can add
them any time. Before you build your first app you will need at least one.

Configure later: **Settings → Repositories**.

---

## Step 5 — Marketplace

A **marketplace** is a git repository of installable apps, assistant skills, and spec
templates. Checked entries are cloned during setup; you can add or remove sources at any time
in the Marketplace app.

![Step 5 — Marketplace, the three default marketplaces and the custom-marketplace row](../../assets/setup-wizard-05-marketplace.png)

Three come pre-listed:

| Marketplace | URL | Checked by default |
|---|---|---|
| BOS Central marketplace | `https://github.com/vaaale/bos-marketplace.git` | ✅ yes |
| Claude Superskills | `https://github.com/ericgandrade/claude-superskills.git` | no |
| Anthropic Skills | `https://github.com/anthropics/skills.git` | no |

Use the **Add a custom marketplace** row at the bottom to register any other git URL
(optional display name), and the trash icon to drop a pre-listed one.

On this step the footer button reads **Finish & Set Up** — that's what kicks off provisioning.

---

## Step 6 — Setting up

After **Finish & Set Up**, the wizard closes its navigation and shows a live **"Setting up
BrowserOS…"** progress screen. Each operation you asked for runs and reports its status —
pending → running → ✅ ok (or ❌ failed with a message). The screen waits until every
operation settles, then opens the desktop.

![The desktop after setup completes](../../assets/setup-wizard-06-desktop.png)

The operations, in order:

1. **Configure AI provider** — persists your step-1 model, base URL, and key.
2. **Set up BOS Source remote** — registers the BOS Source repo as an `origin` remote
   (only if you gave it a URL).
3. **Set up BOS Specifications** — sets up the specs store.
4. **Clone your marketplace \<id\>** / **Create your marketplace \<id\>** — one per
   marketplace you listed in step 4, in order (each is checked against the ones before
   it: an app id may live in only one of your marketplaces).
5. **Add marketplace: \<name\>** — one per checked marketplace, cloned in sequence.

The repositories (BOS Source, BOS Specifications) run first, in parallel; then your AI
provider is saved — saved credentials end the first run, and the system specs can only be
cloned during it; then your marketplaces and the marketplaces you install from run
sequentially. If any
step fails, the screen tells you to **retry it later in Settings → Versions or
Settings → Marketplace** — a failed step never blocks the rest, and the desktop opens
regardless.

That's it. You're on the desktop: **Files, Browser, Assistant, Memory, Scheduler, Docs,
Build Studio, Settings**, and the **Marketplace** — the apps and skills you chose in step 5
are already available.
