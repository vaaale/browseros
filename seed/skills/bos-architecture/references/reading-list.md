# What to read, by what the work touches

| The work touches… | Also read |
|---|---|
| Any UI (a window app, a Settings panel) | `docs/dev/guides/apps.md`, `docs/dev/guides/features-and-components.md`, `docs/dev/guides/style-guide.md` |
| Built-in versus installed app | `docs/dev/apps/built-in-apps.md`, `docs/dev/apps/installed-apps.md`, `docs/dev/apps/marketplace-app.md` (the Marketplace UI, not the `marketplace-item` target) |
| A background service | `docs/dev/apps/services.md` (§11 if it has its own port), and the service-daemons feature in `user-specs` (`file_list('/Specs/user-specs')` finds its Project) |
| An item's server code inside BOS | `docs/dev/plugins/item-plugins.md` |
| Agent tools, delegation, sub-agents | `docs/dev/assistant/overview.md`, `docs/dev/assistant/sub-agents-and-delegation.md`, `docs/dev/assistant/actions-and-tools.md` |
| File tools and the VFS | `docs/dev/file-tools/file-tools.md`, `docs/dev/os-shell/virtual-file-system.md` |
| Settings and config namespaces | `docs/dev/configuration/configuration-system.md` |
| Feature branches, previews, promote, data isolation | `docs/dev/self-modification/live-version-control.md`, `docs/dev/self-modification/data-isolation-datafs.md` |
| A registered repository | `docs/dev/self-modification/project-development.md` |
| Repository and data layout | `docs/dev/repository-and-data-layout.md` |
| Run-loop hooks | `docs/dev/plugins/plugin-pipeline.md` |
| Multi-step automation | Not BOS source: the workflow engine is an installed marketplace item with its own docs (the Docs app, under the item) |
| External tools | `docs/dev/mcp/mcp.md` |
| Memory and skills | `docs/dev/memory/memory.md`, `docs/dev/self-improvement/self-improvement.md` |
| Multi-user and deployment | `docs/dev/deployment.md` |
| Build Studio, spec stores, methods | `docs/dev/build-studio.md`, `docs/dev/method-packs.md` |
| Starting a process | `src/lib/process/` is the only way server code starts one |

BOS's core requirements are the `000-browseros-core` feature in the system store's `core-platform` Project. Read them
when the work touches an area they cover.
