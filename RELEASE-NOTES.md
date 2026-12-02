# BrowserOS v2.9 Release Notes

## Overview

BrowserOS v2.9 gives Build Studio native spec workflows, lets you manage more than one writable marketplace, and makes source updates easier to verify. It also strengthens the isolation between accounts on shared Bastion deployments.

## New Features

### Build Studio and Specification Methods

- **spec-kit** uses upstream v1.4.5 for registered repositories. **spec-kit · BOS** adds BrowserOS's UI design, design review, and test stages for BOS specs and apps.
- **BMAD and OpenSpec** support their own runtime, project configuration, customization, and optional BrowserOS workflow. Build Studio shows the phases and artifacts for the method each spec uses.
- Apps using spec-kit · BOS can have more than one numbered feature spec. A preview's **Specs** report shows how its changes relate to the affected specs, and Promote checks that the report covers the commits being merged.

### Marketplaces and the Desktop

- Use multiple writable marketplaces without moving all your apps into one repository. Build Studio and branch operations resolve an app's owning marketplace.
- Choose default file handlers in **Settings → Associations**, pick another compatible app with **Open with**, and pass files to an app that's already open.
- Resize the chat composer, edit a message and regenerate, keep a stopped reply, and reopen an app-owned conversation without losing its transcript. Voice can start playing while it is still being generated, and conversations can use different voices.

## Improvements and Fixes

- **Git conflicts:** After an automatic rebase hits a conflict, choose **Prefer remote (theirs)** to keep remote changes where Git can resolve the conflict, or choose a background agent. Non-conflicting local work is kept. Failed or timed-out agent sessions can be retried. Untracked files that block integration are reported by name, not removed.
- **Source updates:** The Bastion account page has one **Update source** button. It preserves local commits, uses the selected remote's configured branch unless overridden, and reports the fetched commit and whether the checkout changed. Starting a container does not rebuild the Docker image or prove BrowserOS is ready.
- **Startup and recovery:** Fixed startup failures from retired skill links, self-heal reconciliation running before the Supervisor was reachable, and dependency rebuilds trying to remove a volume still attached to a container.
- **Assistant and app runtime:** Conversation writes are coordinated across processes, compaction accounts for attachment costs, and installed apps have narrower access to services, files, and tools.

## Security and Compatibility

- The Bastion puts each user container on a separate network and verifies requests to it. Server-side sessions apply account changes without waiting for an old session to expire.
- Tool, skill, and MCP allowlists are explicit. Custom agents and marketplace agents that relied on empty lists to inherit access must now list the capabilities they need.
- Marketplace consent applies only to the reviewed commit. If an item changes again, review the new revision before trusting it. Untrusted web content and external chat images are isolated from the desktop.
- GitLab requires `/approve` from a configured approver. Telegram auto-replies require an allow-listed sender and chat. Existing Gmail push configurations need the audience and push service account set for verification.

## Migration Guide

### For Users

1. Back up persistent data and local repositories before upgrading. On startup, the Supervisor migrates writable marketplaces to `data/user-marketplaces/<id>/` and moves existing spec-kit · BOS app specs into numbered feature folders. Update any scripts that refer to the old paths.
2. Review custom agent permissions and method bindings. Agents working on BOS specs should use `spec-kit-bos` rather than vanilla `spec-kit`.
3. In **Account → Source configuration**, choose **Automatic** or select your source remote explicitly. Clear an old **Branch override** if you want the remote's configured branch. `bos-default` tracks the deployment checkout, not the tip of your own remote.

### For Bastion Admins

1. Rebuild and redeploy **both** the Bastion and BOS user images. Updating an individual user's source does not install the new Account page or Bastion changes. Expect users to sign in again; existing source and data are preserved.
2. Set `PUBLIC_URL` to the public HTTPS URL. Check Docker's available bridge address pools before enabling per-user networks on larger installations. See the [deployment guide](docs/dev/deployment.md) for details.
3. Before publishing, tag the matching source, spec-store, and marketplace revisions. After publishing, pull the released system specs into the running BOS.

## Marketplace (bos-marketplace)

- **Workflows** adds loops, reusable run inputs, resumable runs, and interactive steps that pause for user input.
- **BMAD and OpenSpec** add native BrowserOS presets and schemas. OpenSpec can be used for marketplace apps as well as registered repositories.
- **Live Avatar** moves into the installed-app sandbox. **Higgs TTS** supports streamed speech. **Breakout** adds a new playable marketplace game.

## Specs (user-specs and bos-system-specs)

The maintained specs are organized by product area, with current requirements grouped under the specs that own them. Superseded material is archived, and post-migration follow-ups are recorded alongside their owning specs. The matching released system-spec revision should ship with this version.

---

# BrowserOS v2.8 Release Notes

## Overview

This release takes BrowserOS outside its own walls. **Registered projects** let the assistant write, commit, and merge code in *your* repositories, not only in BrowserOS's own source. A **GitLab integration** turns an opened issue into a classified, spec'd, and implemented change, with two approval gates you drive by commenting on the issue. The assistant got easier to work alongside. You can **steer a reply while it is being written**, run **several conversations at once**, and see images and **MCP Apps** inline in the chat. The **Files app** gained multi-select, a real right-click menu, and drag-and-drop. **Appearance** adds wallpaper upload, transparency, and frosted glass. **Logs** open into full record cards. Behind that is a hardening pass: agents are now offered only the tools they were actually granted, crashed services restart on their own, and promote no longer leaves the previous version running.

---

## New Features

### Work on Your Own Projects

A repository you register under **Settings → Repositories** is now a **project** BrowserOS can develop, not just read specs from. BrowserOS *drives* a project but does not *host* it. It writes code, commits, and merges, and it never builds, runs, serves, or installs it.

- **Start from Build Studio**: right-click the project and choose **New feature branch…**. BrowserOS creates `prj/<name>` in *your* repository, kept apart from BrowserOS's own `bos/` branches by its prefix.
- **The developer sub-agent works inside your repository**, with your own toolchain, in a separate worktree. Uncommitted changes in your own checkout stay yours.
- **Merge goes to your project's default branch** and pushes if you have a remote. You are told plainly whether the result was *pushed*, *merged locally only*, or *push failed*. A conflicting branch is left intact.
- **No green light by design**: there is no build or preview for a project, so the assistant runs your project's own test commands and reports what they actually said.
- A project's source is reachable at `/Projects/<id>`.

**Documentation:** [docs/usage/building-and-modifying/working-on-your-projects.md](docs/usage/building-and-modifying/working-on-your-projects.md)

### GitLab Issues → Specs → Implementation

BrowserOS can now react to your GitLab projects. When an issue is opened, an agent classifies it as Bug, Feature, or Improvement and posts a proposed fix or draft spec. It then stops for your approval.

- **Two approval gates, driven by comments**: approve the draft and the agent creates a feature branch and writes the real spec, mockup, and design. Approve the design and it plans, tasks, and implements, stopping at **`Needs Review`**. Ask for changes at either gate and it revises in place.
- **Status labels tell you whose turn it is**: work stages (`Analyzing`, `Design`, `Implementing`, …) versus waiting-on-you states (`Spec Drafted`, `Fix Proposed`, `Design Complete`, `Needs Review`).
- **It never promotes and never merges**. That step is always yours.
- **BOS stores no GitLab credential**: the integration only *receives* webhooks, and everything written back to GitLab goes through a GitLab MCP server you configure and own.
- On a shared, multi-user deployment, a webhook is routed to the right account by its secret token, which is registered automatically when you rotate it.

**Documentation:** [docs/usage/integrations/gitlab.md](docs/usage/integrations/gitlab.md)

### Steer the Assistant Mid-Reply, and Run Conversations in Parallel

- **Steering**: the message box stays usable while a reply is streaming or a tool is running. A correction you send is marked **Steering** and folded in at the next step, without restarting or interrupting a running tool. If the run finishes first, your message is kept as the next turn and is never lost.
- **Several conversations at once**: start a long task, switch away, and start another. Both keep running. A **green dot** marks every conversation with a run in progress, and a **Background run finished** notice appears when one you aren't looking at completes.

**Documentation:** [docs/usage/assistant/using-the-assistant.md](docs/usage/assistant/using-the-assistant.md)

### Images and MCP Apps in the Chat

- **Images render inline**: a tool that returns an image (a render, a screenshot, a chart) shows it in the reply, and the assistant sees it too. The file is saved under `/Attachments` and served by BOS itself, so it displays wherever you are.
- **MCP Apps render in the message**: an MCP server's interactive UI is fetched and rendered inline at the size the app asks for, and the app can call its own server's tools.

**Documentation:** [docs/usage/mcp/mcp-servers.md](docs/usage/mcp/mcp-servers.md)

### Files: Multi-Select, Right-Click Menu, Drag-and-Drop

- **Select several items** with Shift-click, Ctrl/⌘-click, a marquee drag, or Ctrl/⌘+A.
- **A right-click menu** that acts on the whole selection: Open, Rename, Copy, Move… (with a folder chooser), Download, **Download as zip** for folders, and Delete.
- **Drag-and-drop**: drop on another folder to move, drop back into the same folder to copy with non-colliding names, and drag between two open Files windows, which both refresh automatically.

**Documentation:** [docs/usage/apps/files.md](docs/usage/apps/files.md)

### Appearance: Your Own Wallpaper, Transparency, Frosted Glass

- **Upload a wallpaper** (PNG, JPEG, or WebP, up to 10 MB) by clicking or dragging. It is saved to `/Pictures/wallpapers/` and applied immediately.
- **UI transparency** lets the wallpaper show through window chrome, with a built-in readability floor. The default of 100% is unchanged from before.
- **Frosted glass** blurs what shows through, with an adjustable radius.

**Documentation:** [docs/usage/settings/appearance.md](docs/usage/settings/appearance.md)

### Logs You Can Actually Read

- **Every row opens in place** into a full record card: the whole message, the error with its complete stack trace, the component, branch and version, the session and conversation, and the structured payload.
- **Several rows can be open at once**, and they stay open while the list refreshes.
- **Copy JSON** from the card, or right-click a row → **Copy**.
- **The toolbar Log button** shows recent activity with an "errors only" filter and a red badge counting errors from the last 15 minutes.

**Documentation:** [docs/usage/settings/logs.md](docs/usage/settings/logs.md)

### Browser Automation: Signed In, and Able to Save Pages

- **Storage state file**: give the automation browser a session you captured yourself (cookies and localStorage), so it starts signed in to sites you have an account on. BOS refuses to start the browser, with a message naming the fix, if the file can't take effect.
- **User agent**: override the browser's User-Agent for sites that refuse headless browsers outright.
- **`browser_save_page`**: the assistant saves the page it has open straight to a markdown file, including pages a plain web fetch is refused.

**Documentation:** [docs/usage/settings/browser-automation.md](docs/usage/settings/browser-automation.md)

### Build Studio

- **Delete from the tree**: right-click any Project, folder, or feature → **Delete…**. The confirmation says exactly how many units and files it removes, and the deletion lands as a commit on your feature branch.
- **Adopting a Marketplace spec makes a new app of your own**: it is forked into your user apps as a new item, on your active feature branch, and opens under **User Apps**. Previously it landed somewhere Build Studio never showed.
- **Tests run on their branch, against its preview**: an item's or a feature's tests run from that branch's worktree against its preview, never against the running base.

**Documentation:** [docs/usage/apps/build-studio.md](docs/usage/apps/build-studio.md)

---

## Improvements

- **Settings is alphabetical**: the tab list sorts A→Z, so new tabs slot in by name. The **Assistant** tab is now **Agents**.
- **Repositories**: cloning a private repository uses the credential you already gave BrowserOS, and fails with a message naming where to fix it rather than git's cryptic one. A repository with no remote shows **local only** instead of counting every commit as unpushed.
- **Prompt caching works**: the system prompt is now stable across turns, so providers that cache prompts actually do, making turns cheaper and faster.
- **Conversation compaction fixes** for long conversations.
- **PDF conversion keeps section headings** as Markdown headings, and a table page no longer runs the prose of the whole document together.
- **The Docs app renders screenshots and diagrams inline**, served from the same version as the page.
- **Integration polling starts at boot**: Gmail/GSuite events arrive after a restart without anyone opening Settings first, and only one process polls.
- **Data Isolation** reports the capabilities the Supervisor will actually use, and explains a failed hardlink clone as a file-ownership problem rather than a filesystem one.
- **Marketplace apps' sockets to their own services carry your session**, so service-backed apps such as Terminal connect through the bastion.
- **Marketplace app icons survive a restart**. Previously they reverted to the default icon after the next boot.
- **The scheduled conversation review** can now see the conversations it reviews, act on them, and rotate through them.
- **Agents are told where they are**: `run_command` describes the sandbox it really runs in and reports any files a command added to BOS's own checkout. Promote and startup now share one cleanliness check.
- **An end-to-end test rig** provisions its own BOS instance, writes fixtures where that instance reads them, and proves it cleaned up afterwards.
- **Seeded agents** now match what runs in production.

---

## Bug Fixes

- **Agents were offered server tools nobody granted them**: 18 server tools without a registry entry, including `git_push`, `git_merge`, and `skill_patch`, reached every agent regardless of its allowlist. Server tools are now deny-by-default.
- Build Studio's `create_project`, `rename_project`, and `delete_project` tools were never actually available to it.
- **A crashed service never restarted on its own**. The restart was refused by its own state check.
- **Promote left the previous version's server running**. The orphaned server kept the scheduler lock, so scheduled jobs ran pre-promote code.
- A merge that never ran, or an escalation, deleted the feature branch as though the merge had succeeded.
- A marketplace-item branch could be reclaimed mid-session.
- One answered self-heal decision could resume the case up to three times.
- A directory listing failed when a file was renamed away mid-listing.
- GitLab webhooks were rejected with 401 on multi-user deployments.
- `mcp_server_list` advertised servers outside the agent's allowlist.
- Settings → Repositories showed no Push/Pull for a registered repository that keeps its specs in a subfolder, and Build Studio failed to load OpenSpec artifacts from such a repository.

---

## Removed

- **The System Tools settings page** and the legacy unsandboxed `POST /api/system/bash` endpoint behind it, which now returns 404. Nothing in the product read that toggle. Command execution is governed only by **Settings → Command Execution**.
- **The Knowledge bases tab** in the per-agent editor. The Knowledge Base item and its tools are unaffected.

---

## Breaking Changes

- **Server tools are deny-by-default.** A server tool reaches an agent only if the agent's allowlist grants it, which requires a registry entry. The `git_*` repository tools, `skill_patch`, and the event tools (`emit_event`, `ack_event`, …) are now unavailable to agents until registered and granted. Custom agents that relied on them through the old loophole will no longer see them.
- `POST /api/system/bash` has been removed.

---

## Migration Guide

### For Users

- **Nothing required.** Existing agents, specs, and data keep working.
- **GitLab users**: in your GitLab webhook settings, tick **Comments** as well as **Issues events**, or replying on an issue will never reach the agent.
- **Optional**: register a repository under Settings → Repositories to develop it as a project, and set up a storage state file if you want the automation browser signed in.

### For Bastion Admins

- **Pull the latest image**: it includes the GitLab webhook routing, the service-socket session fix, and the promote process-group fix.
- **GitLab on a shared deployment**: users who set up a webhook before this release must **Rotate secret** once and paste the new token into GitLab. Rotating is what registers the token for routing.

---

## Marketplace (bos-marketplace)

- **OKF Knowledge Base** has grown into a full knowledge base: a durable, human-readable store of Markdown bundles with full-text and concept search (`okf_search`), people as searchable terms, a paged two-level table of contents, a legible concept graph, and re-ingest of a document or whole bundle through a run queue. Pages a web fetch is refused are acquired through the browser, and a re-ingest replaces its document only when the run completes. A worker out-of-memory crash on large job histories is fixed.
- **Terminal** opens its shell socket through the BOS broker, so it connects through the bastion.
- **Agentic Text Editor** improvements and e2e coverage.

## Specs (bos-system-specs)

New and updated specifications for this release, including 008 Files multi-select and drag-and-drop, 039 log viewer card, 040 appearance personalization, 041 settings cleanup, 046–050 (browser form-fill schema, file CRUD path guard, MCP server-list allowlist, chat steering, MCP args fragility), 052 spec-tree delete, 053 project development, 002 GitLab integration, 004 browser automation (storage state and User-Agent), 028 marketplace sandbox (service sockets through the broker, adopt into user apps), and 032 self-heal pin.

---

## Support

- **Documentation**: [docs/](docs/)
- **Issue Reports**: GitHub Issues
- **Architecture Guide**: [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)

---

# BrowserOS v2.7 Release Notes

## Overview

This release teaches BrowserOS to help fix itself, and stops hardcoding how you build things. **Self-healing** lets BOS notice that something in its own source is broken, investigate, build a fix on a preview, and hand it to you — never installing anything on its own. **Method packs** turn the spec methodology into data: spec-kit ships as the default pack, and OpenSpec or BMAD can drive the same pipeline without touching BOS's source. **Browser automation** was rebuilt around a real, stateful browser the assistant drives per conversation, with screenshots it can actually see. All **file tools moved to the server**, so scheduled and headless runs can finally work with your files. Plus **conversation archiving**, live streaming **tool cards**, a **Repositories** settings tab, and a substantial production-hardening pass across the bastion, the Supervisor, and the test suite.

---

## New Features

### Self-Healing

BrowserOS can notice when something in *itself* is broken, work out what, and build you a fix. The loop: something fails → a Diagnostician investigates BOS's own source → if it's a real gap, a fix is built on a preview → you get told → **you decide**. BOS never installs a fix for you.

- **Build Studio → Self-Heal** — the one place everything lives: the case list, each case's conclusion, consent cards, preview status, and run actions.
- **Report a problem yourself** — describe what you tried, what you expected, and what happened; the Diagnostician reads BrowserOS's real source to distinguish a genuine gap from a usage error. The assistant can file a report on your behalf ("that looks like a BOS bug, report it").
- **Automatic triggers are opt-in** — out of the box only the explicit trigger is on. In Settings → Self Improvement you can enable hard-error, repeated-failure, workflow-timeout, and log-event triggers. Failures that are clearly not BOS's fault (network, expired API keys, rate limits, OOM) are filtered out before anything is spent.

**Documentation:** [docs/usage/self-healing.md](docs/usage/self-healing.md)

### Method Packs — Pluggable Spec Frameworks

The spec pipeline is no longer hardcoded to GitHub spec-kit. A framework is now **data** — a descriptor declaring its phases, sections, leaf markers, and artifact order — and BOS evaluates every framework through the same code.

- **spec-kit ships as the default pack** (`seed/method-packs/spec-kit/`), in exactly the shape a marketplace pack uses; `.specify/` is gone from the source tree. **OpenSpec** and **BMAD** are supported as alternative methods.
- **Customize by overlay or fork** — shadow a single file of an installed pack (a prompt, a template) and keep receiving upstream improvements, or fork a new named workflow with its own structure and bind it per store or per Project.
- **The method tools live in their own group** — the family is now `methods_*` (`workflow_list` became `methods_list`), and structural edits go through one function behind both the Build Studio canvas and the agent's `workflow_edit`.
- **Build Studio picks the method up front** — the "New app" flow asks for the app's name and its method first, then suggests the branch. Apps created on a feature branch are discoverable on it and carry a branch badge.

**Documentation:** [docs/dev/method-packs.md](docs/dev/method-packs.md)

### Browser Automation, Rebuilt

The assistant can now drive a *real*, stateful browser — navigate, fill forms, click through flows, extract data, take screenshots — through a family of first-class `browser_*` tools that all operate on **one live browser per conversation**: what one call navigates to, the next can click.

- **Screenshots land in your Files app under `/Screenshots`** and are also shown to the assistant, so it can see the page it captured.
- **Off by default, policy-controlled** — allowed/blocked origins, headless mode, an isolated profile with no access to your real cookies, a downloads switch, and a consent policy from "no prompt within allowlist" to "ask before each use". Changing settings reconfigures the managed browser without a restart.

**Documentation:** [docs/usage/settings/browser-automation.md](docs/usage/settings/browser-automation.md)

### Conversation Archiving

Archive the threads you're done with — nothing is deleted, and everything can come back.

- **Archived section** at the bottom of each agent's conversation list, collapsed by default with a count badge; archive state is shared across every app that lists conversations, live.
- **Archived conversations are read-only**, enforced by the server — with an "Unarchive to continue" button right in the banner.

**Documentation:** [docs/usage/assistant/archiving-conversations.md](docs/usage/assistant/archiving-conversations.md)

### Repositories Settings Tab

**Settings → Repositories** shows everything BrowserOS knows as a git repository — the spec stores, BrowserOS's own source, your marketplace, and any project you add — answering at a glance what kind of repository each one is (which decides what you can do in it) and whether it has unsaved or unpushed work.

**Documentation:** [docs/usage/settings/repositories.md](docs/usage/settings/repositories.md)

### Live, Readable Tool Cards

- **Each tool completes on its own** — when the assistant runs several tools in parallel, every card flips to done the moment *that* tool finishes, not when the slowest one does.
- **Delegations stream live** — a sub-agent's tool results appear in the delegation's card as each completes, with an "n of m nested" counter, instead of one dump at the end.
- **A recursive, human-readable tree** — a one-line action summary as the header; inside, Input as structured key–value rows (with a raw-JSON toggle) and Output rendered as its natural type (Markdown, highlighted JSON or code, with copy buttons). A delegation's output is the sub-agent's own cards, one level in — drill as deep as the delegation went.

---

## Improvements

- **All eleven `file_*` tools are now server tools** — file work no longer needs an attached browser, so scheduled jobs, Telegram-triggered runs, and other headless runs can read and write your files.
- **Claude Code plugin marketplaces work without a manifest `skills[]` array** — skills are auto-discovered from the plugin's `skills/` directory (e.g. `obra/superpowers`), with sensible version and display-name fallbacks.
- **Marketplace item skills install by symlink** — they show a read-only badge, update together with their item, and are removed by uninstalling it; to customize one, duplicate it under a new name.
- **Telegram** — the bot can auto-reply to incoming messages, MarkdownV2 escaping is done correctly on the server, and webhook registration is validated instead of assumed.
- **Bastion login audit log** — every credential check is appended as a JSON line to `/data/audit/login.log` (simple provider only), with outcome, reason, IP, and user agent.
- **Supervisor hardening** — promote now guards against data loss, worktree directories git has disowned are reclaimed, and a directory is only trusted as a data clone once its provisioning completion marker exists. Data clones use hardlinks.
- **The unit suite can no longer touch a live deployment** — running `npm run test:unit` inside a running BOS used to create *real* feature branches, worktrees, and data clones through the Supervisor; every ambient path is now sandboxed, and test fixture branches are enforced to the `bos/testfixture-*` namespace.
- **One coverage report over all of BOS** — `npm run test:coverage` now spans `src/`, `bastion/`, and the Supervisor with lcov output for CI.

---

## Bug Fixes

- An installed marketplace item can no longer terminate the BrowserOS process.
- Fixed a WebSocket authentication security issue.
- Fixed a bug in automatic git conflict resolution.
- Fixed auto-provisioning of data clones.
- Fixed the Event Viewer config panel not scrolling.

---

## Breaking Changes

- **Method tool renames** — `workflow_list` is now `methods_list`, and the whole method-tool family moved to the `methods_*` prefix in its own tool group. Skills or scripts that referenced the old names need updating.
- `.specify/` no longer exists in the source tree — its templates, scripts, and process agents now live in the spec-kit method pack. Anything that pointed at `.specify/...` paths directly should go through the method-pack layer instead.

---

## Migration Guide

### For Users

- **Nothing required.** Existing specs keep working — spec-kit remains the default method, now served from the pack layer.
- **Optional:** enable Browser Automation in Settings (off by default), and turn on the self-healing triggers you're comfortable with in Settings → Self Improvement (only the explicit trigger is on out of the box).

### For Bastion Admins

- **Pull the latest image** — this release includes the promote data-loss guard and the data-clone provisioning fixes.
- **Login audit log** — credential checks now append to `/data/audit/login.log` on the `bastion-data` volume; tail it with `docker compose exec bastion tail -f /data/audit/login.log`.

---

## Support

- **Documentation** — [docs/](docs/)
- **Issue Reports** — GitHub Issues
- **Architecture Guide** — [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)

---

# BrowserOS v2.6 Release Notes

## Overview

This release is mostly about correctness under real production load. A **scheduler concurrency bug** that could fire the same scheduled job several times at once — across BOS's own base/preview/dev processes — is fixed with a real cross-process locking scheme. **Promote** no longer times out behind a reverse proxy on larger builds. Alongside that: **tool groups** give you direct control over how the assistant's tools are organized and described, a new **file-type handler** contract lets apps declare which files they open, and tool search (`find_tools`) was consolidated into one, better-ranked implementation.

---

## New Features

### Tool Groups

Every assistant tool now belongs to a group — Web, Files, Gmail, Scheduler, and so on — visible and editable from **Settings → Tools**.

- **Editable group description and aliases** — the text a group's description carries is exactly what the assistant's system prompt shows in its tool-group index, and what its own tool search ranks against. Add aliases for words your team actually uses that the built-in description doesn't contain.
- **Editable per-tool descriptions** — rewrite what the model sees for any single tool, with **Reset** back to the built-in text.
- **Marketplace items bring their own group** — a service that exposes tools registers its own group at startup, and its overrides survive the service stopping and starting again.
- **"Unresolved tool group" surfacing** — a tool pointing at a group id that doesn't exist shows up as a visible error in Settings → Tools instead of being silently bucketed into a placeholder.

**Documentation:** [docs/usage/settings/tools.md](docs/usage/settings/tools.md)

### File-Type Handlers

Apps can now declare which file types they open, and the Files app honors it.

- **Double-click or "Open with…"** — launches the declared handler (built-in or installed) with the file's path and an `open`/`edit` action.
- **"Always open with"** — picking a render-capable handler sets it as the type's default; it falls back cleanly to the manifest default (or the Files app's own preview/editor) if that app is later uninstalled.
- **Correct relative links in previews** — a new path-shaped raw-file route (`/api/fs/raw/<path>`) means a previewed HTML document's relative `<link>`/`<script>` references resolve against its own folder instead of 404ing.

**Documentation:** [docs/dev/apps/file-handlers.md](docs/dev/apps/file-handlers.md)

### Sharper Tool Search

`find_tools` is down to a single implementation (two dead duplicates removed), now ranking matches by a real per-term relevance score across a tool's id, description, aliases, and group — instead of a grab-bag of ad hoc heuristics.

---

## Improvements

- **Scheduler concurrency, fixed at the root** — BOS runs several server processes over the same data (base, preview, dev), and the scheduler could dispatch the same due job once per process. One process now wins an election to own dispatch, and every individual job run additionally takes its own disk lock for its whole duration — so a job runs exactly once no matter how many processes are alive. See [docs/dev/automation/scheduler-concurrency.md](docs/dev/automation/scheduler-concurrency.md).
- **Promote no longer blocks on one HTTP request** — it now returns a job id immediately and the UI polls until the merge actually finishes, so a reverse proxy in front of BOS can no longer cut it off mid-build. Promote also now requires you to be actively previewing the candidate, not just seeing a passed health check.
- **OpenCode's context window follows your settings** — a context-window size set in Settings → Dev Harness is now written into OpenCode's own model config, instead of OpenCode silently falling back to its built-in default (which can be wrong and let a run overflow).
- **Supervisor test coverage** — a large expansion of tests around promote, push, worktree provisioning, and credential handling, targeting the concurrency and auth edge cases that have historically caused production incidents.

---

## Bug Fixes

- Fixed a scheduled job dispatching multiple times concurrently across BOS's live server processes — the main driver of this release.
- Fixed Promote requests being cut off mid-merge by a reverse proxy's request timeout on larger builds.
- Fixed rebuilding an already-installed app from the assistant (`app_build`) silently creating a second, disconnected item instead of updating the original.

---

## Breaking Changes

None. Existing installs upgrade in place.

---

## Migration Guide

### For Users

- **Nothing required.** Existing tool groups and file-type associations are populated from the built-in defaults automatically.
- **Optional:** visit Settings → Tools to rename group descriptions or add your own search aliases if the defaults don't match how your team talks about a tool family.

### For Bastion Admins

- **Pull the latest image** — this release includes the scheduler double-dispatch fix, which matters most in multi-process deployments (base + preview running together).
- **Expect promote to take longer to report done** — it's now a polled background job rather than one blocking request; this is expected and avoids the reverse-proxy timeout issue from earlier releases.

---

## Support

- **Documentation** — [docs/](docs/)
- **Issue Reports** — GitHub Issues
- **Architecture Guide** — [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)

---

# BrowserOS v2.5 Release Notes

## Overview

This release is about BrowserOS noticing things and acting on them. A new **event and notification system** gives every app and background service a way to tell you something happened. The assistant can now **show** you images and video instead of describing them. Build Studio organizes work into **Projects**, each with its own branch and workspace. Git conflicts are now handed to a **resolution agent** instead of dead-ending with "fix this yourself". Memory gained real **search**. And Workflow Manager has moved out of BrowserOS core into the Marketplace.

---

## New Features

### Events & Notifications

Apps and background services can now raise events — a new email, a finished workflow run, a health warning, a completed assistant task — and you see them in one place.

- **Bell icon in the toolbar** — shows a live unread count, no refresh needed. Click it to open the new **Event Viewer** app.
- **Open with…** — clicking an event opens whichever app handles that event type. If several can handle it, you pick one, optionally as the default for that type from then on.
- **Processing vs. read** — an event shows a spinner while background handlers are still working on it and a checkmark when they're done, updating live. That's separate from whether *you* have read it.
- **Full history** — for events no app claims, the Event Viewer shows the payload and the complete processing history: which handlers ran, what they returned, and any failures.
- **Mark all as read** in one click.

**Documentation:** [docs/usage/features/events.md](docs/usage/features/events.md)

### The assistant can show you things

A new preview window (`web_view`) lets the assistant open content on your desktop rather than describing it in text.

- **HTML, images, and video** — mockups, charts, screenshots, and clips open in an ordinary BOS window you can move and resize. Images scale to fit; video gets a normal player with seek, volume, and fullscreen.
- **From anywhere** — your files, a web address, or generated on the spot.
- **Works with plain `http://` machines on your network** — media is fetched through BrowserOS, so a clip from a render box or camera plays inside a page served over `https://` that browsers would otherwise block.
- **Playback options in plain language** — "loop it", "start it muted", "autoplay it".

**Documentation:** [docs/usage/assistant/web-view.md](docs/usage/assistant/web-view.md)

### The assistant can see images and video

Beyond showing you media, the assistant can now read it: inspect an image directly, pull keyframes out of a video to understand what happens in it, and convert documents (PDF, Office files, web pages) to markdown it can actually reason over.

### Projects in Build Studio

Specs are now organized into **Projects** rather than one flat list.

- **Group related features** — a Project holds everything for one app or area, with plain sub-folders allowed underneath for further organization. Feature numbering (`001-…`, `002-…`) restarts within each Project.
- **Activate a Project to work on it** — right-click → **Activate** creates a dedicated git branch and workspace, so in-progress work never collides with anyone else's. The tree shows each Project's active branch, or "inactive".
- **Per-Project controls** — Discard, Push feature branch, Rename/Delete, and View history with one-click Restore (history works even when the Project is inactive).

**Documentation:** [docs/usage/apps/build-studio.md](docs/usage/apps/build-studio.md)

### Git conflicts get resolved, not reported

When a merge or rebase conflicts anywhere BOS manages git — its own source, a spec store, `user-apps`, a mounted repo — the operation no longer stops with a "resolve manually" message.

- **A resolution agent takes over** — it works inside the affected repo and resolves what it can on its own.
- **A conflict pane opens in Build Studio** — you only get asked about the decisions the agent genuinely can't make.
- **Sessions survive restarts** — an interrupted resolution is picked back up rather than lost.

**Documentation:** [docs/dev/features/git-conflict-resolution.md](docs/dev/features/git-conflict-resolution.md)

### Memory that can actually be searched

- **Meaning-based search** — the assistant finds relevant memories even when your wording doesn't match theirs, combining a semantic signal with keyword matching and ranking by relevance, recency, and importance.
- **Optional and graceful** — semantic search uses an embeddings endpoint configured alongside your AI provider (Settings → AI Provider); leave the URL and key blank to reuse your main provider. If your provider has no embeddings support, search still works on keywords, recency, and importance with no error.
- **Self-tidying topics** — a memory write never fails or gets silently truncated for being too large. The topic is flagged and reorganized by a background consolidation pass instead.
- **Corrections keep history** — when you say something that contradicts an earlier memory, the old entry is marked "not current" rather than deleted. You only see the current one day-to-day.

**Documentation:** [docs/usage/memory/how-memory-works.md](docs/usage/memory/how-memory-works.md)

### Installed apps can drive the assistant

Marketplace apps run sandboxed for safety, which previously cut them off from the assistant entirely. A new **assistant capability** lets an app that asks for it start and stream an assistant run through BrowserOS itself — no security relaxation required. Apps can also query and call installed services the same way.

**Documentation:** [docs/dev/assistant/assistant-broker.md](docs/dev/assistant/assistant-broker.md)

### Google Workspace app

A built-in **GSuite** app joins the existing integration, giving Gmail, Drive, and Calendar a proper window rather than assistant-only access.

---

## Improvements

- **Faster assistant turns** — the assistant now runs independent tool calls in parallel instead of one at a time, and streams tool activity as it happens rather than after the fact.
- **Visible reasoning** — a reasoning card in the Assistant window shows what the assistant is thinking through on models that support it.
- **Long conversations hold up better** — the conversation-compaction system was redesigned, fixing several cases where very long conversations lost context or hit provider limits.
- **Services expose their own tools** — an installed service can publish tools directly to the assistant, so installing a service extends what the assistant can do without any BOS change.
- **Marketplace and app installs** — installing an item on a feature branch no longer collides with the same item installed on your main line, and a service's id is validated before anything is written.
- **Build Studio** — the file tree, resizable panes, and HTML artifact rendering all follow the branch you're actually working on; pane sizes persist across sessions.
- **Files** — upload and download files directly in the Files app.
- **Voice** — live avatar support is more tightly integrated with the assistant, and voice output is more reliable when toggling between modes.
- **Dev Harness** — improved configuration for both Claude Code and OpenCode, including model auto-complete and token-based authentication.
- **Promote and update pipeline** — the supervisor that builds and promotes BOS's own source was rebuilt into focused modules, with more reliable pull, push, worktree, and promotion handling.
- **Logging and log viewers** — clearer messages and better viewers throughout.

---

## Bug Fixes

- Fixed out-of-memory crashes in long-running deployments.
- Fixed voice mode being spoken after it was turned off, or spoken twice.
- Fixed the `.next` build cache going stale after "Update Source", which broke API routes.
- Fixed several feature-branch bugs: branch creation, branch elicitation, worktree handling, and missing branches in Build Studio.
- Fixed spec reads and writes following different branches, which could show stale content.
- Fixed OAuth token refresh, GSuite integration, and Telegram webhook handling.
- Fixed marketplace install buttons missing for non-app item types.
- Fixed the plugin loader failing under the Next.js bundler.
- Fixed a race condition when updating source in multi-user deployments.
- Fixed UI sluggishness, window resizing, blurry dialogs, and desktop icon placement.

---

## Breaking Changes

### Workflow Manager is now a Marketplace app

Workflow Manager has been removed from BrowserOS core and now ships as a Marketplace item. Its API routes and built-in tools are gone from the core product.

**What to do:** install **Workflow Manager** from the Marketplace to keep using workflows. Your existing workflow definitions are unaffected.

### Sub-agents no longer delegate further

A sub-agent can no longer spin up its own sub-agents. Delegation is one level deep, which makes runs easier to follow and stops runaway agent chains. If you had an agent relying on nested delegation, restructure it to delegate from the main assistant instead.

---

## Migration Guide

### For Users

- **Install Workflow Manager from the Marketplace** if you use workflows.
- **Turn on semantic memory search (optional)** — set an embeddings model in Settings → AI Provider. Leave the base URL and API key blank to reuse your main provider's.
- **Activate a Project before editing its specs** in Build Studio — right-click the Project → Activate. Existing specs are organized into Projects automatically.
- **Nothing else is required.** Existing installs upgrade in place.

### For Bastion Admins

- **Pull the latest image** — this release includes the out-of-memory fix and the `.next` cache fix for "Update Source".
- **Expect a rebuilt supervisor** — promote, pull, and push are handled by new modules; check the System Monitor page after upgrading to confirm containers are serving normally.

---

## Support

- **Documentation** — [docs/](docs/)
- **Issue Reports** — GitHub Issues
- **Architecture Guide** — [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)

---

# BrowserOS v2.0 Release Notes

## Overview

This release focuses on making BrowserOS easier to set up and safer to run for real: a guided first-run Setup Wizard, a rebuilt Dev Harness that lets you bring your own coding-agent backend and credentials, a video "presence" avatar for voice conversations, a reworked Marketplace, a fix for a serious production memory-leak/OOM issue, and a new secrets model for headless/service-to-service authentication.

---

## New Features

### Guided Setup Wizard

First-time setup is now a proper 6-step wizard instead of a single form.

- **Step-by-step onboarding** — AI Provider → Dev Harness → Data Isolation → Git Repos → Marketplace sources → live "Setting Up" progress screen.
- **AI Provider step** — pick your provider/model, enter an API key or base URL, with a live model list fetched from the provider.
- **Git Repos step** — pre-filled defaults for the BOS source repo, spec store, and your personal user-apps repo, all editable.
- **Marketplace step** — choose which app marketplaces to add on first boot (e.g. BOS Central, Claude Superskills, Anthropic Skills).
- **Live progress** — the final step runs the actual provisioning steps and reports success/failure for each one as it happens.

### Bring-Your-Own Coding Agent (Dev Harness)

Settings → Dev Harness has been rebuilt so you can choose and authenticate your own coding-agent backend for BOS's self-modification/Build Studio flows.

- **Claude Code or OpenCode** — pick the harness, then configure it independently of the other.
- **Multiple auth methods for Claude Code** — credential-file login (default), API key + base URL, AWS Bedrock, or Google Vertex AI.
- **New: OAuth setup-token auth** — authenticate the headless Claude Code CLI running inside BOS via `claude setup-token`, a dedicated long-lived token that won't conflict with your own local `claude` login.
- **Multiple auth methods for OpenCode** — credential-file, a named provider (Anthropic, OpenAI, OpenRouter, Groq, DeepSeek, etc.), Bedrock, Vertex, Azure, or a fully custom provider (npm package + model id).
- **Per-CLI model selection**, now with auto-complete.
- **MCP servers in the harness** — any server configured in Settings → MCP Servers can be flagged "Include in Dev Harness" to be folded automatically into the generated harness config.

**Documentation:** [docs/usage/settings/dev-harness.md](docs/usage/settings/dev-harness.md)

### Video Presence for Voice Mode

Voice conversations can now show an animated video "face" for the assistant, not just play audio.

- **Video toggle** — a new button next to the mic opens a small window showing the assistant's face while it talks (only shown if you have an avatar plugin installed).
- **Audio/video linked correctly** — turning off the speaker turns off the face too; closing the face window reverts to audio-only.
- **Plugin-based** — the underlying surface is provided by a BOS plugin (e.g. a "Live Avatar" plugin), so third parties can supply their own avatar engine.
- **More reliable voice output** — voice output is now a single three-state setting (off / audio / avatar) instead of two overlapping toggles, fixing bugs where replies could be spoken after voice was turned off, or spoken twice.

**Documentation:** [docs/dev/features/voice-mode.md](docs/dev/features/voice-mode.md), [docs/usage/assistant/using-the-assistant.md](docs/usage/assistant/using-the-assistant.md)

### Marketplace: Sources Sidebar

The Marketplace app has a new master-detail layout.

- **Sources sidebar** — an "All" entry plus one entry per marketplace (including "My Apps", your own private marketplace), each showing a live item count and a warning icon if its manifest fails to parse.
- **Filter by source or search** — click a source to filter the catalogue, or use the search box across all sources; both can be combined.
- **Fixed missing install buttons** — items that are plugins rather than apps (e.g. a voice engine like "Live Avatar") previously had no install/uninstall control at all; every installable item type (app, service, voice engine, integration, server plugin) is now recognized correctly.

**Documentation:** [docs/dev/apps/marketplace-app.md](docs/dev/apps/marketplace-app.md), [docs/usage/tutorials/marketplace.md](docs/usage/tutorials/marketplace.md)

### Build Studio: Rendered Web Views + Conversation Reviewer

- **HTML rendering** — Build Studio's viewer now renders HTML artifacts (e.g. UI mockups) live in a sandboxed frame instead of showing raw markup as text.
- **Branch-aware previews** — the rendered web view now correctly follows whichever feature branch you're currently working on.
- **New Conversation Reviewer agent** — a read-only sub-agent you can invoke to audit a past BOS conversation for problems (wrong tool calls, ignored instructions, false success claims, misdirected delegation) and produce a written report with concrete fixes. It never applies changes itself.

**Documentation:** [docs/dev/build-studio.md](docs/dev/build-studio.md)

### Google Workspace CLI for the Assistant

The assistant's run-command tool can now invoke a Google Workspace CLI (`gws`) directly, giving it a scriptable way to work with Gmail, Drive, and Calendar from a terminal-style command in addition to the existing browser-based GSuite OAuth integration.

**Documentation:** [docs/usage/integrations/gsuite.md](docs/usage/integrations/gsuite.md), [docs/dev/run-command/run-command.md](docs/dev/run-command/run-command.md)

### Headless & Service-to-Service Authentication

A new secrets model lets non-browser clients (filesystem-mount clients, sync agents, marketplace service workers) authenticate through Bastion's reverse proxy using per-service credentials, without requiring a Bastion code change for every new service.

**Documentation:** [docs/dev/features/headless-client-auth.md](docs/dev/features/headless-client-auth.md)

---

## Improvements

### Deployment & Bastion (Multi-User Docker)

- **Fixed a serious out-of-memory issue** — user containers were unintentionally serving BOS in `next dev` (development) mode instead of production mode, causing unbounded memory growth over time. Containers now build and serve via `next start`.
- **New: Pull without discarding local changes** — re-provisioning now offers `pull-and-update-src` (fetch + merge, keeps your local commits) alongside the existing `update-src` (fetch + hard reset). Both now clear the stale `.next` build cache automatically.
- **New System Monitor page** — surfaces whether BOS is actually serving requests (not just "container Up"), restart counts, and OOM-kill detection.
- **No more idle auto-stop** — containers no longer stop themselves after an idle timeout.
- **Fixed a shallow-clone bug** — source updates/pushes could silently fail after a platform redeploy (e.g. Dokploy re-cloning); this is now detected and auto-repaired at startup and on push.
- **Fixed WebSocket proxying for voice** — the supervisor was reading service config from the wrong path, silently dropping `wss://` voice connections with no visible error.

**Documentation:** [docs/dev/deployment.md](docs/dev/deployment.md), [docs/dev/self-modification/live-version-control.md](docs/dev/self-modification/live-version-control.md)

### Assistant

- **Improved context compaction** — reduced cases where important context was dropped too aggressively during long conversations.
- **Faster chat input** — fixed UI sluggishness while typing in the assistant chat box.
- **Streaming tool calls** — tool call output now streams incrementally instead of appearing all at once.

### Build Studio & Agents

- **Strengthened architect agents** — improved reliability of the "architect" agents used for planning and reviewing specs.
- **Updated Build Studio agent and skills** — refined seeded agent/skill definitions for spec authoring, and fixed tools that referenced non-existent capabilities.

---

## Bug Fixes

- Fixed GSuite OAuth redirect URL and client-secret upload handling.
- Fixed Telegram webhook URL construction.
- Fixed the "top tools" list in Settings → Versions.
- Fixed linking of `user-data` in the supervisor.
- Fixed a stale marketplace/user-apps path mismatch after aligning `user-apps/` with the marketplace layout.
- Fixed the `install_app` tool and updated related agent/skill definitions.

---

## Breaking Changes

None. Existing BOS installs upgrade in place; the Setup Wizard only runs for new installs.

---

## Migration Guide

### For Users

- **Re-run onboarding not required** — existing installs keep their current configuration; the new Setup Wizard only appears for fresh installs.
- **Dev Harness** — if you previously relied on interactive credential-file login for Claude Code, consider switching to the new OAuth setup-token option in Settings → Dev Harness to avoid conflicts with your local `claude` CLI session.
- **Voice + Video** — install an avatar plugin (e.g. "Live Avatar") from the Marketplace to enable the new video presence window in voice mode.

### For Bastion Admins

- **Update your deployment** — pull the latest `bastion/` image; containers will now serve in production mode (`next start`), resolving the OOM issue present in earlier builds.
- **Use `pull-and-update-src`** when you want to update a user's BOS source while preserving their local commits; use `update-src` only when you intentionally want to discard local changes.
- **Check the new System Monitor page** after upgrading to confirm containers are serving correctly.

---

## Support

- **Documentation** — [docs/](docs/)
- **Issue Reports** — GitHub Issues
- **Architecture Guide** — [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)

# BrowserOS v1.7 Release Notes

## Overview

This release introduces major new capabilities for extensibility and repository integration, significant enhancements to the Files app, and a completely rearchitected plugin and service system.

---

## New Features

### Service Daemons

Services are now first-class citizens in BrowserOS. Install and manage long-running background worker threads (WebSocket servers, pollers, daemons) directly from the Marketplace or develop your own.

- **Install from Marketplace** — Services are installable just like apps, with the same version control and rollback semantics.
- **Settings UI** — New Settings → Plugins → Services panel shows all installed services with live status, start/stop/restart controls, configuration panels, and log viewers.
- **Bundled UI optional** — Services can include an optional app for interaction, but the service itself runs in the background.
- **Worker thread isolation** — Services run as Node.js worker threads with configurable memory limits, crash recovery with exponential backoff, and graceful shutdown.
- **Configuration** — User-editable config files with JSON Schema validation; runtime state (actual port/host binding) kept separate.
- **Dependency management** — Services can declare dependencies on other services; the system respects startup order.

**Documentation:** [docs/dev/apps/services.md](docs/dev/apps/services.md)

### Plugin Pipeline for the Assistant

Extend the assistant's behavior without modifying BOS source code. Plugins can hook into the LLM call flow, intercept tool calls, and customize the system prompt.

- **Extensible hooks** — Plugins can implement any subset of: `beforeRun`, `extendSystemPrompt`, `beforeToolCall`, `afterToolCall`, `afterRun`, `onRunFinished`, `onError`.
- **Built-in plugins** — Two example plugins ship with BOS:
  - **bos-compaction** — Compresses old conversation turns to reduce context size.
  - **bos-memory** — Manages persistent user/project/feedback memories.
- **Configuration in Settings** — Plugins appear in Settings → Plugins with config panels driven by JSON Schema.
- **Safe execution** — Every hook is guarded with a 15-second timeout and try/catch; a slow or crashing plugin never blocks the assistant.

**Documentation:** [docs/dev/plugins/plugin-pipeline.md](docs/dev/plugins/plugin-pipeline.md)

### External Git Repository Integration

Register external git repositories, manage multiple remotes, and authenticate via OAuth (GitHub/GitLab), personal access tokens, or SSH keys.

- **Register external remotes** — Point BOS at GitHub, GitLab, or any git-over-HTTPS/SSH server from Settings → Versions.
- **OAuth authentication** — Connect your GitHub or GitLab account; tokens are stored in BOS's encrypted secrets store and automatically refreshed.
- **Multi-remote push** — Push the current branch to multiple registered remotes simultaneously with a single command.
- **Mount remote branches** — Clone any branch from a registered remote into the VFS so its files appear alongside your local content.
- **Conflict resolution** — Detect ahead/behind state, merge, squash-merge, or stash-commit to resolve diverged branches.
- **Auto-push** — Enable auto-push per remote to automatically push commits to one or more remotes.
- **Comprehensive logging** — All git operations are logged to JSONL with sensitive data redacted.

**Documentation:** [docs/git-external-repos.md](docs/git-external-repos.md)

**Agent Tools:**
- `git-mounts` — List, create, delete, and sync mounted remote branches.
- `git-remotes` — Register/unregister external remotes, configure OAuth.
- `git-push` — Push to selected remotes.

### Files App: Upload and Download

Improved file management in the VFS with support for bulk uploads and folder downloads.

- **Drag-and-drop upload** — Drag files from your desktop or another app and drop them into any folder; upload progress shown in a banner.
- **Download single files** — Right-click any file and select Download to save it to your computer.
- **Download folders as ZIP** — Right-click any folder and select Download as ZIP to bundle the entire contents (including subfolders) into a `.zip` archive.
- **Fixed `/Specs` directory display** — The Specs folder now properly appears in the Files app.

**Documentation:** [docs/usage/apps/files.md](docs/usage/apps/files.md)

### Voice Mode Support

BrowserOS now integrates with voice services for audio input/output in the chat interface (Docker deployment with voice services enabled).

- **Docker Compose Integration** — Voice services are included in the Docker Compose stack when enabled.
- **Seamless Chat Integration** — Use your voice to interact with the assistant and hear responses read aloud.

### Workflows App Migration

The Workflows app has been fully migrated to the new architecture, improving compatibility and maintainability.

---

## Improvements

### Settings UI Enhancements

- **Plugins Tab** — Unified panel for both plugins and services with live status updates via NDJSON event streams.
- **Dev Harness Improvements** — Auto-complete model selection dropdown and improved logging viewers.
- **Account Management** — Enhanced bastion UI for multi-user deployments with better account and lifecycle management.

### Git Operations

- **Improved terminal support** — Better WebSocket proxying for services with their own network ports in Docker deployments.
- **GitFS enhancements** — Improved handling of git repository origins and syncing.
- **Bastion improvements** — Fixed Docker provisioning, resolved memory leaks, improved log redirection.

### Developer Experience

- **Enhanced documentation** — New design heuristics guide, extended apps/services/plugins documentation with examples and troubleshooting.
- **Better error messages** — More actionable error handling throughout the assistant and UI.
- **Skill additions** — New `skill_patch` tool for fine-grained skill modifications.

### Docker Deployment (Multi-User)

- **Supervisor enhancements** — Better service port proxying, improved artifact rendering, fixed Dokploy compatibility.
- **Improved provisioning** — Cleaner `.next` cache management, resolved timeout issues during updates.
- **Memory management** — Fixed memory leaks in long-running bastion processes.

---

## Bug Fixes

- Fixed empty `/Specs` directory appearing in Files app.
- Fixed Terminal Service WebSocket proxying in supervised environments.
- Fixed blurry dialogs in the UI.
- Fixed git promote/branch elicitation workflow issues.
- Resolved compaction and memory loop issues that could cause boot failures.
- Fixed race conditions in bastion update source operations.
- Fixed missing git repository initialization for user-apps and other critical directories.

---

## Architecture & Documentation

New documentation added:

- **[Design Heuristics](docs/dev/design-heuristics.md)** — Architectural principles for extending BOS safely.
- **[Plugin Pipeline](docs/dev/plugins/plugin-pipeline.md)** — Complete guide to writing plugins.
- **[Service Daemons](docs/dev/apps/services.md)** — Comprehensive guide to building services.
- **[External Git Repository Integration](docs/git-external-repos.md)** — Setting up and using multiple git remotes.
- **[Extended API Reference](docs/dev/api-reference.md)** — Updated endpoint documentation.
- **[Repository & Data Layout](docs/dev/repository-and-data-layout.md)** — Clarified data organization.

---

## Breaking Changes

None. This release is fully backward compatible with v1.6.

---

## Migration Guide

### For Users

- **New Services & Plugins** — The Marketplace now includes services in addition to apps. Installed services appear in Settings → Plugins.
- **Voice Mode** — If deploying with Docker, voice services are available (see `docker-compose.yml` for configuration).
- **OAuth for Git Repositories** — You can now authenticate with GitHub/GitLab accounts from Settings → Versions instead of relying on SSH keys alone.

### For Developers

- **Building Services** — See [Service Daemons documentation](docs/dev/apps/services.md) for the complete guide. Services are structured like apps but run as worker threads.
- **Building Plugins** — See [Plugin Pipeline documentation](docs/dev/plugins/plugin-pipeline.md). Plugins hook into the assistant's run loop.
- **Extending Git Operations** — See [External Git Repository Integration guide](docs/git-external-repos.md) for adding remote support to custom agents.

---

## Known Limitations

- **Services in `npm run dev`** — Worker thread creation under Turbopack bundler requires a workaround; always test services with a real `npm run dev` environment, not just unit tests.
- **Port auto-retry** — A service configured to a port already in use fails hard; the user must change the port in Settings.
- **Container services** — Services run as worker threads only; Docker/container-based services are not supported in v1.7.
- **Direct function exports** — Services communicate only via the `postMessage` IPC protocol; direct function exports are not available.
- **`hooks/` directory** — Service hooks are inert; the hookable system exists but isn't wired yet (spec FR-034–FR-037).

---

## Testing

Comprehensive test coverage has been added:

- **E2E tests** — External repository integration, file upload/download, OAuth flows.
- **Unit tests** — Services, git operations, OAuth providers, sync status, mounts.
- **Benchmarks** — Git performance under various workloads.

Run tests with:

```bash
# Unit tests
npx playwright test -c playwright.unit.config.ts tests/services/
npx playwright test tests/gitops/

# E2E tests
npx playwright test e2e/
```

---

## Thank You

This release includes contributions and improvements across the entire BrowserOS platform. Thanks to everyone who reported issues, tested features, and provided feedback.

---

## Installation & Upgrade

To upgrade from v1.6:

```bash
git pull origin main
npm install
npm run dev
```

Docker users:

```bash
docker pull browseros:latest
docker-compose up -d
```

For detailed upgrade instructions, see [docs/dev/deployment.md](docs/dev/deployment.md).

---

## Support

- **Documentation** — [docs/](docs/)
- **Issue Reports** — GitHub Issues
- **Architecture Guide** — [docs/dev/architecture-overview.md](docs/dev/architecture-overview.md)
