# BrowserOS documentation

BrowserOS documentation is split into two trees by audience. Both are kept in sync
with the codebase (the **code is the source of truth**; intentional divergence from
the specs in `specs/` is tracked in [`specs/discrepancies.md`](../specs/discrepancies.md)).

---

## 📘 [`docs/usage/`](usage/introduction.md) — for users

How to *use* BOS: the desktop, the built‑in apps, the Assistant, memory, skills,
building/modifying things, Settings, and live version control.

Start at **[Introduction](usage/introduction.md)**.

- **Desktop:** [windows & dock](usage/desktop/desktop-windows-and-dock.md)
- **Apps:** [Files](usage/apps/files.md) · [Browser](usage/apps/browser.md) · [Assistant](usage/apps/assistant.md) · [Memory](usage/apps/memory.md) · [Docs](usage/apps/docs.md) · [Settings](usage/apps/settings.md)
- **Assistant:** [using it](usage/assistant/using-the-assistant.md) · [agents & personalities](usage/assistant/agents-and-personalities.md) · [delegation & sub‑agents](usage/assistant/delegation-and-sub-agents.md) · [previewing content](usage/assistant/web-view.md)
- **Files:** [working with your files](usage/file-tools/working-with-your-files.md)
- **Memory:** [how memory works](usage/memory/how-memory-works.md)
- **Self‑improvement:** [learning from experience](usage/self-improvement/learning-from-experience.md) · [skills](usage/self-improvement/skills.md) · [self‑healing](usage/self-healing.md)
- **Building & modifying:** [building apps](usage/building-and-modifying/building-apps.md) · [modifying BOS](usage/building-and-modifying/modifying-bos.md) · [working on your own projects](usage/building-and-modifying/working-on-your-projects.md)
- **Settings:** [overview](usage/settings/overview.md) · [AI provider](usage/settings/ai-provider.md) · [dev harness](usage/settings/dev-harness.md) · [appearance](usage/settings/appearance.md) · [associations](usage/settings/associations.md) · [browser automation](usage/settings/browser-automation.md) · [data isolation](usage/settings/data-isolation.md) · [logs](usage/settings/logs.md)
- **Versions:** [live version control](usage/versions/live-version-control.md)
- **MCP:** [MCP servers](usage/mcp/mcp-servers.md)
- **Integrations:** [GSuite (Gmail / Drive / Calendar / Contacts)](usage/integrations/gsuite.md) · [Telegram](usage/integrations/telegram.md) · [GitLab (webhook → issue triage)](usage/integrations/gitlab.md)

> The in‑OS **Docs app** renders these trees (`docs/usage` + `docs/dev`) as a
> **read‑only** reader, so users can read this documentation inside BOS.

---

## 🛠️ [`docs/dev/`](dev/architecture-overview.md) — for the developer agent

How BOS is *built* — for Claude Code and human contributors extending or modifying
BOS. Mirrors the usage structure with implementation detail, file paths, and recipes.

Start at **[Architecture overview](dev/architecture-overview.md)**.

- [Repository & data layout](dev/repository-and-data-layout.md)
- **OS shell:** [window manager & store](dev/os-shell/window-manager-and-store.md) · [VFS](dev/os-shell/virtual-file-system.md) · [settings & wallpaper](dev/os-shell/settings-and-wallpaper.md)
- [Configuration system](dev/configuration/configuration-system.md)
- **Apps:** [Apps guide](dev/guides/apps.md) · [built‑in](dev/apps/built-in-apps.md) · [installed (GitFS)](dev/apps/installed-apps.md)
- **Features & components:** [Features & components guide](dev/guides/features-and-components.md)
- **Assistant:** [overview](dev/assistant/overview.md) · [actions & tools](dev/assistant/actions-and-tools.md) · [sub‑agents & delegation](dev/assistant/sub-agents-and-delegation.md) · [API](dev/assistant/api/assistant-api.md)
- **File tools:** [the agent's VFS surface](dev/file-tools/file-tools.md) — all eleven `file_*` tools, the branch‑coupling rules, and the recipe for adding one
- [Memory](dev/memory/memory.md) · [Self‑improvement](dev/self-improvement/self-improvement.md) · [Self‑healing](dev/self-healing/self-healing.md)
- [MCP](dev/mcp/mcp.md) · [Browser automation](dev/automation/browser-automation.md) · [Scheduler concurrency](dev/automation/scheduler-concurrency.md) · [Web proxy](dev/web-proxy/web-proxy.md)
- **Self‑modification:** [live version control](dev/self-modification/live-version-control.md) · [project development](dev/self-modification/project-development.md) · [DataFS](dev/self-modification/data-isolation-datafs.md) · [testing](dev/self-modification/testing.md)
- [API reference](dev/api-reference.md) · [Extending BOS](dev/extending-bos.md) · [Design heuristics & gotchas](dev/design-heuristics.md)

---

## Screenshots and other images

Images live in **`docs/assets/`** — one shared tree beside `usage/` and `dev/`,
not inside either. A page references one **relative to itself**, so from a page
two levels down the reference climbs back to the docs root:

```markdown
<!-- in docs/usage/tutorials/marketplace.md -->
![Marketplace app — empty state](../../assets/marketplace/01-marketplace-open.png)
```

A bare `](assets/foo.png)` means `docs/usage/tutorials/assets/foo.png` — a
sibling directory — and is the one mistake worth checking for, because it looks
right and resolves nowhere.

The Docs app rewrites these references onto `/api/docs/asset/<docs-root-relative
path>` when it renders (`src/lib/docs/asset-url.ts`), because the markdown is
rendered into the desktop document at `/`, where a file‑relative path has nothing
to resolve against. Embeddable types are the allowlist in that module — anything
else is left as written.

`npm run test:unit -- tests/apps/docs-image-refs.test.ts` walks every page in
both trees and fails on any reference that does not resolve to a real file, so a
broken screenshot is a test failure rather than something a reader discovers.

---

## Keeping docs in sync

When you add, change, or remove an app or feature:

1. Update the relevant page(s) under `docs/usage/` and `docs/dev/` — the in‑OS
   Docs app renders these automatically (there's no separate runtime copy).
2. If the architecture changed, update `specs/` (and note any code↔spec divergence in
   `specs/discrepancies.md`).
3. If the thing you changed is an **installed marketplace item**, its docs do NOT
   belong here — they live inside the item (`<item>/docs/usage/<Name>/`,
   `<item>/docs/dev/<Name>/`) and the Docs app overlays them onto these two trees
   at read time. See [Installed apps](dev/apps/installed-apps.md) § "The `docs/`
   facet". When a feature MOVES out of BOS core into an item, delete its pages
   here in the same change — two copies is the failure mode, not a safety net.
