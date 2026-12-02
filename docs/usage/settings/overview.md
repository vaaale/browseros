# Settings overview

**Settings** is organized into tabs, one per configuration area. Pick a tab on the
left; its options appear on the right.

Two things make BOS Settings special:

1. **Apps and features add their own tabs.** Settings isn't a fixed list — each
   feature registers a configuration "namespace" that becomes a tab.
2. **Every setting is also an assistant tool.** Anything you can change here, you
   can also just *ask the assistant to change*. Registering a tab automatically
   exposes its fields to the assistant.

---

## The tabs

The tab list is sorted **alphabetically by name**, so a tab added by a new feature
or app slots straight into the list. Some of the most-used ones:

| Tab | Purpose |
|---|---|
| **[Agents](../assistant/agents-and-personalities.md)** | Create and edit agents (each conversation picks its own). |
| **[AI Provider](ai-provider.md)** | Provider, model, API key, token limits. |
| **[Appearance](appearance.md)** | Wallpaper, fit, accent color. |
| **[Associations](associations.md)** | Which app opens a file when you double-click it; which apps can open any file. |
| **[Apps](../apps/settings.md#apps)** | Uninstall / restore / purge installed apps. |
| **[Browser Automation](browser-automation.md)** | Let the assistant drive a real browser. |
| **[Command Execution](command-execution.md)** | Let the assistant run shell/Python/Node in a sandbox. |
| **[Data Isolation](data-isolation.md)** | How previewed versions isolate data. |
| **[Dev Harness](dev-harness.md)** | How Claude Code runs for development. |
| **Integrations** | Connect third-party services (e.g. [GSuite](../integrations/gsuite.md)) via OAuth. |
| **[Skills](../self-improvement/skills.md)** | Browse and edit the skill library. |
| **[Tools](tools.md)** | Tool groups, the descriptions the model sees, and discovery limits. |
| **[Versions](../versions/live-version-control.md)** | Preview / promote / stop BOS versions. |

---

## Secrets

Secret fields (like the **API key**) are **never** returned to the screen in
plaintext. The field only indicates whether a value is set — so your key can't be
read back out of BOS.
