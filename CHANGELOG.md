# Changelog

## 2026-12-02 (v2.9)

### Highlights

- **Build Studio and method packs**: Use upstream spec-kit in registered projects or the BrowserOS flavor for BOS specs and apps. BMAD and OpenSpec offer native BrowserOS presets and schemas, with method-specific maps and setup.
- **Multiple writable marketplaces**: Create or register more than one marketplace. Each app stays tied to the marketplace that owns it, including during branch work and promotion.
- **Safer Git updates**: Repository conflicts offer **Prefer remote (theirs)** or optional background agent resolution, with progress and retry. The Bastion account page has one **Update source** action that preserves local commits and reports the branch and commit it fetched.
- **Stronger isolation**: Per-user Bastion networks and server-side sessions, stricter app and tool permissions, and Marketplace consent tied to the commit you reviewed.

### Added

- Preview **Specs** reports compare changes with the specifications they affect. Promote checks reconciliation against the source and spec commits it is about to merge.
- **App associations**: Pick defaults in Settings and use **Open with** for other compatible apps. Apps can also declare events they handle and receive files in an existing window.
- **Conversation controls**: Edit and regenerate replies, keep partial replies, and continue app-owned conversations after closing and reopening their presentation. The composer can be resized.
- **Streaming speech**: Playback can start before synthesis finishes. Preview voices, pick conversation-specific voices, and replay stored app replies.
- **Workflows integration** for loops, run inputs, resumable executions, and interactive UI steps that wait for input.

### Changed

- A spec-kit · BOS app now stores numbered features in `items/<id>/specs/NNN-feature/`. OpenSpec apps can use their own `openspec/` directory. Build Studio displays each unit's own phases and artifacts.
- Agents get only explicitly granted tools, deferred tools, skills, and MCP servers. An absent or empty list grants nothing. Method skills are scoped to the active work.
- Compaction uses provider token counts where supported, includes attachment costs, and keeps the conversation within the selected model's budget.
- Marketplace repository updates run through installed-item consent and reload. Git push uses the checked-out branch as the source and the configured remote branch as the destination.

### Fixed

- Pull reports untracked files that block integration without removing them. Confirmed force push refuses to replace a remote that moved after review.
- Account source updates honor the selected remote's configured branch when no override is set. A container start is no longer presented as proof the new build is ready.
- Supervisor exposes the required read-only startup state so self-heal can reconcile previews. Retired skill links no longer break production builds, and startup migrations cover linked writable marketplaces.
- Rebuild dependencies removes the container before recreating its dependency volume. Scheduler jobs register before the scheduler starts, and closed Terminal windows no longer crash the page.
- GitLab approvals are checked against configured approvers, Telegram auto-replies require an allow-listed sender and chat, and secrets are masked in logs and service settings.

### Upgrade Notes

- Back up persistent data and repositories. Upgrade the Bastion and BOS user image together; expect users to sign in again. See [the v2.9 release notes](RELEASE-NOTES.md) for the data migrations and integration checks.

## 2026-10-15

### Highlights

- **BrowserOS can develop your own repositories.** Register a repository and it becomes a project: the assistant works on a `prj/*` branch inside it, with your own toolchain, then merges into your default branch and pushes. BrowserOS never builds, runs, or installs a project, so the evidence it works is your project's own test output.
- **GitLab issues become implementations.** An opened issue is classified and answered with a proposed fix or a draft spec. You approve by commenting, the agent writes the real spec and design on a feature branch, and on a second approval it implements, stopping at `Needs Review`. It never promotes or merges.
- **Steer the assistant while it works, and run several conversations at once.** Corrections sent mid-reply are folded in at the next step without restarting anything, and every conversation keeps running when you switch away.
- **Images and MCP Apps appear in the chat.** Tool-returned images render inline and are visible to the assistant, and MCP Apps render inside the message.
- **Agents get only the tools they were granted.** Server tools are now deny-by-default, closing a gap that handed 18 unregistered tools, including `git_push` and `skill_patch`, to every agent.

### Added

- **Registered projects**: `prj/*` branches in your own repositories, delegation inside the project's worktree, merge into its default branch with a truthful pushed / local-only / failed result, and `/Projects/<id>` in the VFS.
- **A GitLab integration**: webhook receiver, an issue-triage agent with two comment-driven approval gates and status labels, comment-driven resumption, and per-account webhook routing on multi-user deployments.
- **Chat steering** and **concurrent conversations**, with a running indicator per conversation and background-run-finished notices.
- **Inline images** from tools (saved under `/Attachments`) and **inline MCP Apps** that size themselves and can call their own server's tools.
- **Files app** multi-select (Shift, Ctrl/⌘, marquee, Ctrl/⌘+A), a selection-wide right-click menu with Copy, Move…, and Download as zip, and drag-and-drop moves and copies, including between two windows.
- **Appearance**: wallpaper upload, UI transparency, and frosted glass.
- **Log record cards** that open in place with full message, stack, and payload, plus a toolbar Log button with an error badge.
- **Browser automation** storage-state sign-in, User-Agent override, and `browser_save_page`.
- **Build Studio** delete-from-tree with an exact count before confirming, and adopt-a-Marketplace-spec into a new app of your own.
- **Branch-scoped test runs**: a feature's or item's tests run from its branch worktree against its preview, plus an e2e rig that provisions its own instance.

### Changed

- Settings tabs are sorted alphabetically; the **Assistant** tab is now **Agents**.
- The system prompt is stable across turns, so provider prompt caching works.
- PDF conversion keeps section headings and no longer fuses prose around table pages.
- Integration polling starts at boot, under the same single-process election as the scheduler.
- Private repositories clone with the credential BrowserOS already holds, and remote-less repositories show **local only**.
- Marketplace apps' sockets to their own services go through the broker carrying your session.
- `run_command` describes the sandbox it actually runs in and reports files a command added to BOS's checkout; promote and startup share one cleanliness check.
- Seeded agents were brought in line with production.

### Removed

- The System Tools settings page and the legacy `POST /api/system/bash` endpoint.
- The Knowledge bases tab in the per-agent editor.

### Fixed

- Server tools without a registry entry reached every agent regardless of its allowlist. They are now deny-by-default.
- Build Studio never actually had `create_project`, `rename_project`, or `delete_project`.
- Crashed services never restarted on their own.
- Promote left the previous version's server running, still holding the scheduler lock.
- A merge that never ran, or an escalation, deleted the feature branch.
- A marketplace-item branch could be reclaimed mid-session.
- One answered self-heal decision could resume the case up to three times.
- A directory listing failed on a file renamed away mid-listing.
- GitLab webhooks were rejected with 401 on multi-user deployments.
- `mcp_server_list` advertised servers outside the agent's allowlist.
- Marketplace app icons reverted to the default after a restart.
- Repositories whose specs live in a subfolder had no Push/Pull and failed to load OpenSpec artifacts.

## 2026-09-24

### Highlights

- **BrowserOS can help fix itself.** When something in BOS's own source breaks, a Diagnostician investigates, and if it's a real gap a fix is built on a preview and handed to you — you decide, BOS never installs it for you. Everything lives in Build Studio → Self-Heal; automatic triggers are opt-in per Settings → Self Improvement.
- **The spec methodology is now pluggable.** A spec framework is data — a descriptor of phases, sections, and artifacts. spec-kit ships as the default method pack, OpenSpec and BMAD are supported, and a pack can be customized by overlaying single files (keeping upstream improvements) or forked into a named workflow bound per store or Project.
- **The assistant drives a real browser.** Browser automation was rebuilt around one live, stateful browser per conversation with first-class `browser_*` tools; screenshots land in `/Screenshots` and the assistant can see them. Off by default, with origin allowlists, an isolated profile, and a consent policy.
- **File tools work everywhere now.** All eleven `file_*` tools moved to the server, so scheduled jobs and other headless runs can read and write files without a browser attached.
- **Conversations can be archived** — hidden without deleting anything, read-only until unarchived, shared live across every app that lists conversations.

### Added

- **Self-healing** — case list, consent cards, and preview status under Build Studio → Self-Heal; explicit reporting by you or the assistant; opt-in hard-error / repeated-failure / workflow-timeout / log-event triggers with non-BOS failures (network, API keys, rate limits, OOM) filtered out before anything is spent.
- **Method packs** — spec-kit seeded as a pack under `seed/method-packs/`, OpenSpec and BMAD descriptors supported, overlay and fork customization, and a `methods_*` tool family in its own group. `.specify/` is gone from the source tree.
- **Stateful browser automation** — a family of `browser_*` tools over one managed browser per conversation, screenshots into the VFS and into the model's vision, policy reconfiguration without restart.
- **Conversation archiving** — collapsed Archived section per agent, server-enforced read-only state, one-click unarchive.
- A **Repositories settings tab** listing every git repository BOS manages — kind, writability, workflow binding, and unsaved/unpushed state at a glance.
- **Live tool cards** — parallel tools complete independently, delegations stream nested results as they finish, and every card is a recursive tree with structured Input rows, typed Output rendering, raw-JSON toggle, and copy buttons.
- **Bastion login audit log** — every credential check appended as a JSON line to `/data/audit/login.log`.
- **Build Studio "New app" flow** — name the app and pick its method first, then a branch is suggested; apps created on a feature branch are discoverable on it with a branch badge.

### Changed

- **All `file_*` tools are server tools** — file work no longer requires an attached browser and is available to headless and scheduled runs.
- **Claude Code plugin marketplaces** — skills are auto-discovered from a plugin's `skills/` directory when the manifest has no `skills[]` array, with version and display-name fallbacks.
- **Marketplace item skills install by symlink** — read-only in the editor, updated with their item, removed by uninstalling it.
- **Telegram** — bot auto-replies, correct server-side MarkdownV2 escaping, validated webhook registration.
- **Method tool renames** — `workflow_list` → `methods_list`; the whole family moved to the `methods_*` prefix.
- **Supervisor hardening** — promote guards against data loss, disowned worktree directories are reclaimed, data clones require a provisioning completion marker and use hardlinks.
- **The unit suite is fenced off from live deployments** — ambient Supervisor paths are sandboxed so `npm run test:unit` inside a running BOS can no longer create real branches, worktrees, or data clones; fixture branches must be named `bos/testfixture-*`, enforced by a test.
- **Coverage** now spans `src/`, `bastion/`, and the Supervisor in one lcov-reporting c8 run.

### Fixed

- An installed marketplace item could terminate the BrowserOS process.
- A WebSocket authentication security issue.
- A bug in automatic git conflict resolution.
- Auto-provisioning of data clones.
- The Event Viewer config panel not scrolling.

## 2026-09-07

### Highlights

- **A scheduled job can no longer run twice.** BOS runs several server processes over one data root (base, preview, dev) — the scheduler could dispatch the same due job once per process. A container-wide lock now elects one daemon owner and locks every dispatch, so a job runs exactly once no matter how many processes are alive.
- **Tools are organized into groups you can rename and retune.** Settings → Tools now shows every tool grouped (Web, Files, Gmail, Scheduler, and so on), with an editable description and search aliases per group — the same text the assistant's own tool search and system-prompt index use to decide what's worth looking into.
- **Apps can declare which file types they open.** Double-click a file, or right-click → "Open with…", and the right app launches with the file — built-in or installed, render or edit.
- **Promoting a feature branch no longer times out behind a reverse proxy.** Promote now runs as a background job you poll for completion instead of one long blocking request.
- **Tool search got sharper and simpler.** The three different `find_tools` implementations are down to one, with real relevance ranking instead of a grab-bag of heuristics.

### Added

- **Tool groups** — every assistant tool belongs to a group; expand one in Settings → Tools to rewrite its description or add your own search aliases, with **Reset** to restore the built-in text. A group with unresolved tools (a marketplace item's manifest pointing at a group id that doesn't exist) is surfaced as a visible warning instead of being filed away silently.
- **File type handlers** — apps declare `fileHandlers` in their manifest (built-in or installed) and the Files app launches the right one on double-click or "Open with…", with a per-type "always open with" selection that falls back cleanly if the app is later uninstalled.
- A new **path-shaped raw file route** (`/api/fs/raw/<path>`) so a previewed HTML document's relative links and scripts resolve against its own folder instead of 404ing.
- The chat's **active feature branch** can now be set or cleared through the API directly, serialized against the assistant's own message saves so the two can't race.
- **OpenCode's context window** now follows whatever you set in Settings → Dev Harness instead of silently falling back to OpenCode's own built-in default for the model.

### Changed

- **Scheduler dispatch is now locked at two layers**: one elected daemon owns ticking, and every individual job dispatch takes its own disk lock for the run's duration — closing a bug where a non-idempotent scheduled job (e.g. a daily review) could fire several times concurrently and blow through context limits.
- **`find_tools` is one implementation now**, ranking matches by a real per-term relevance score across a tool's id, description, aliases, and group — two duplicate, now-dead implementations were removed.
- **Promote is asynchronous** — it returns a job id immediately and the UI polls until the merge actually finishes, and it now requires you to be actively previewing the candidate first rather than just seeing a passed health check.
- The supervisor's promote/push/worktree pipeline picked up a large expansion of test coverage aimed at the concurrency and credential-handling edge cases that have historically caused production incidents.

### Removed

- The old standalone discovery API route and the per-subagent `tools.ts` allowlist file — both fully superseded by tool groups and the capability registry.

### Fixed

- Rebuilding an already-installed app from the assistant (`app_build`) could silently create a second, disconnected item instead of updating the original.
- A scheduled job dispatching multiple times across live server processes (see Highlights).
- Promote requests being cut off mid-merge by a reverse proxy's request timeout on larger builds.

## 2026-08-30

### Highlights

- **BrowserOS can now tell you when something happens.** A bell in the toolbar shows a live unread count, and a new Event Viewer collects everything apps and background services raise — a finished run, a new message, a health warning. Click an event and the app that handles it opens.
- **The assistant can show you things, and see them.** It can open images, video, and HTML in a preview window on your desktop instead of describing them — and it can read them too, inspecting an image or pulling keyframes out of a video to understand what's in it.
- **Specs are organized into Projects.** Group related features under one Project, activate it to get its own branch and workspace, and work without colliding with anything else in progress.
- **Git conflicts get resolved instead of reported.** When a merge or rebase conflicts anywhere BOS manages git, a resolution agent takes over and only asks you about decisions it genuinely can't make.
- **Memory can be searched by meaning.** Ask a question in your own words and the assistant finds the relevant memory even when the wording doesn't match. Contradictions mark the old entry as no longer current rather than deleting it.

### Added

- An **Event Viewer** app and a toolbar bell with a live unread count, including "open with…" routing so the right app handles each event type.
- A **preview window** the assistant opens to show HTML, images, and video — from your files, a web address, or generated on the spot, with playback options in plain language.
- The ability for the assistant to **read images and video** directly, and to convert PDFs, Office documents, and web pages to text it can reason over.
- **Projects** in Build Studio, with per-Project activation, branch and workspace, push, discard, and file history with one-click restore.
- An **agent-driven git conflict resolution** flow with a conflict pane in Build Studio, and sessions that survive a restart.
- **Semantic memory search** alongside keyword search, with automatic fallback when your provider has no embeddings support.
- Automatic **memory consolidation** — oversized topics are reorganized in the background instead of rejecting or truncating writes.
- A built-in **Google Workspace app** for Gmail, Drive, and Calendar.
- The ability for installed Marketplace apps to **drive the assistant** and call installed services, without weakening their sandbox.
- **Upload and download** in the Files app.
- A **reasoning card** in the Assistant window on models that support it.

### Changed

- The assistant now runs **independent tool calls in parallel** and streams tool activity live, so turns finish noticeably faster.
- **Conversation compaction was redesigned**, fixing cases where very long conversations lost context or hit provider limits.
- **Installed services can publish their own tools** to the assistant, so installing a service extends what the assistant can do.
- Installing an item **on a feature branch** no longer conflicts with the same item installed on your main line.
- The **promote / pull / push pipeline** was rebuilt into focused modules for more reliable source updates and promotions.
- Build Studio's tree, panes, and HTML rendering now consistently follow the branch you're working on, and pane sizes persist across sessions.

### Removed

- **Workflow Manager is no longer part of BrowserOS core** — it ships as a Marketplace app. Install it from the Marketplace to keep using workflows; existing workflow definitions are unaffected.
- **Sub-agents can no longer delegate to further sub-agents.** Delegation is one level deep, which keeps runs followable and prevents runaway agent chains.

### Fixed

- Out-of-memory crashes in long-running deployments.
- Voice replies being spoken after voice was turned off, or spoken twice.
- A stale build cache after "Update Source" that broke API routes.
- Several feature-branch bugs: branch creation, elicitation, worktree handling, and branches missing from Build Studio.
- Spec reads and writes following different branches, which could show stale content.
- OAuth token refresh, Google Workspace integration, and Telegram webhook handling.
- Missing install buttons in the Marketplace for items that aren't apps.
- A plugin loader failure under the Next.js bundler.
- A race condition when updating source in multi-user deployments.
- UI sluggishness, window resizing, blurry dialogs, and desktop icon placement.

## 2026-07-11

### Highlights

- **Conversations now run on the server, not the browser.** Assistant conversations keep running even if you close the tab, reload, or switch devices — reopening a conversation reconnects to whatever the assistant was already doing instead of losing progress. Stopping a run now reliably stops it, from any tab.
- **Live UI mockups during app design.** When you ask the assistant to design an app with a UI, it can now sketch and iterate on the actual interface live in a new "UI Preview" window, styled to match BrowserOS's dark theme, instead of describing the UI in text.
- **A new guided path for building features end-to-end.** Say "I want to build X" and the assistant can now walk you through the whole lifecycle — requirements, UI design, spec, branch, plan, implementation, tests, and promoting or discarding the result — instead of you having to drive each step yourself.
- **Tools are more resilient.** Slow or hung tool calls now time out (configurable in Settings) and are reported back to the assistant instead of silently hanging the conversation. Conversation history can no longer be corrupted by two things saving at once.
- **Memory is now per-agent.** Each assistant agent keeps its own memory instead of sharing one pool, so different agents don't bleed context into each other.

### Added

- A guided **feature-wizard** flow for building a new BOS feature from scratch, start to finish.
- A **UI Preview** app the assistant can open to render and iterate on live UI mockups while designing an app with you.
- A new **app-design skill** that interviews you about what you want, categorizes the request, and designs the UI live before handing off implementation.
- **Configurable tool timeouts** in Settings, so you can control how long the assistant waits on a slow tool before giving up and reporting the failure.
- A **self-improvement indicator** so you can see when the assistant is reflecting on and refining its own behavior after a task.
- Automatic conversation titling, generated once a conversation actually finishes rather than guessed early.
- **Multimodal attachments** — the assistant can now receive images/files as part of a message through the new conversation engine.
- A **unified activity log** in the toolbar showing recent frontend, backend, and system activity in one place, color-coded by severity, with an "errors only" filter.
- Expanded **Build Studio** guidance covering every stage of writing a spec (clarify, plan, tasks, analysis, implementation, convergence).
- New developer-facing guides on building apps and features within BrowserOS.

### Changed

- **Which tools an assistant agent can see is now controlled entirely from Settings**, per agent — there's no more hidden, built-in list of tools that are hidden by default regardless of what you configure. If you had an agent relying on tools being hidden automatically, you'll need to hide them explicitly now.
- **Settings' tool listing is easier to read** — tool names no longer get cut off, and descriptions are shown in a larger, more legible size.
- **Reopening a spec you already had open now shows the latest edits.** Previously, reopening the same document (or hitting refresh) could keep showing stale content until you navigated away and back.
- **Highlighting a section of a spec is more reliable and complete** — it now scrolls to and highlights the entire section (not just the heading), and stays highlighted until you click it away, instead of fading on a timer or silently failing.
- **The Memory app** has been updated throughout to reflect memory now being organized per agent.
- The main Assistant window now runs on the new, more reliable conversation engine.

### Removed

- The **old chat engine** and all of its tool-registration wiring have been fully retired in favor of the new server-run engine.
- The **old shared memory file** has been replaced by the new per-agent memory system.

### Fixed

- Conversations with a lot of tool activity no longer get truncated when reloaded, and auto-titling works for them again.
- Tool call arguments were sometimes getting silently dropped when passed through MCP integrations — fixed, so tools now receive the arguments the assistant intended.
- Fixed a bug where a newly opened window's tools (e.g. right after opening UI Preview) weren't usable until the assistant's *next* conversation turn — they're now available immediately.
- Removed some leftover error noise in the browser console when closing a conversation.
