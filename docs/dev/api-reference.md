# API reference

All server endpoints (`src/app/api/**/route.ts`) plus the two non‑`/api` routes.
Handlers are server‑side; clients reach them via `fetch`. Routes that **stream**
return **NDJSON** (line‑delimited JSON), not a single body.

**A state‑changing request from another origin is refused, for every route.**
Any `/api/**` request other than GET/HEAD/OPTIONS whose `Sec-Fetch-Site` is
present and is neither `same-origin` nor `none` — another web page, or an
installed app in its opaque‑origin sandbox sending a no‑CORS `text/plain` POST —
is answered **403** by `src/proxy.ts` before any route runs. A caller with no
`Sec-Fetch-Site` is not a browser (the Supervisor, Bastion's headless clients, a
webhook sender, curl) and passes. The policy is `isSameOriginRequest`
(`src/lib/http/same-origin.ts`); no route repeats it
(`tests/http/cross-site-writes.test.ts`).

---

## OS shell

| Route | Methods | Purpose |
|---|---|---|
| `/api/fs` | GET (`op=list\|read\|stat`), POST (`op=write\|mkdir\|delete\|rename\|copy\|move`) | VFS operations. A missing path is **404**, a read/permission/disk failure **500**, anything else that cannot be served as asked (a directory read as a file, an unknown op) **400** |
| `/api/fs/raw` | GET `?path=` | Raw VFS bytes (images, …). Honours one `Range: bytes=…` (206 + `Content-Range`; 416 past the end; several ranges → the whole file) and sends `Accept-Ranges: bytes`, so a video can seek |
| `/api/fs/raw/<path>` | GET | The same bytes, path‑shaped — what a previewed **document** is loaded from, so its relative `href`/`src` references resolve against its own VFS folder |
| `/api/fs/upload` | POST `multipart/form-data` (`path`, `files`) | Drag‑and‑drop upload target — writes one or more files into a VFS directory |
| `/api/fs/download` | GET `?path=` | Download a file as an attachment, or a folder as an in‑memory zip (recursive) |
| `/api/settings` | GET, PATCH | OS settings (`data/settings.json`) |
| `/api/config` | GET, PATCH | Config namespaces (schemas + values; PATCH a namespace). A schema's `link` says what an app may open the tab at (068); `drawnIn` that another tab draws it and it is no tab of its own — an item's voice-engine panel with no sink, `"voice"` (066 FR-020) |
| `/api/config/link` | POST | May Settings be opened at this page? (068, behind `__bos.settings.open`) Body `{ tab, section?, item? }` — `tab` a namespace (the Agents tab is `assistant`), `section`/`item` only where the schema's `link` declares them (an agent by exact id). Answers `{ link }` normalized, or `{ error, name: "SettingsLinkRefusedError" }` — **400** malformed (not an object, a non-string, an unknown option, a section without its agent), **404** no such page (an unknown tab — naming every tab — section or agent). A `drawnIn` tab is judged as its own page, then answered as the tab that draws it (`plugin:higgs-tts` → `{ tab: "voice" }`) |
| `/api/health` | GET | `{ ok: true }` — Supervisor health gate |
| `/api/system/setup` | GET, POST | First‑run wizard: GET `{ firstRun }` (setup not completed and no AI credentials yet — `isFirstRun`); POST marks setup complete |
| `/api/system/setup/repos` | POST | The wizard's repository step: `op` `bos-specs` (`{ url?, branch? }`) — first run only (`isFirstRun`, `src/lib/system/first-run.ts`, the rule that opens the wizard): after it, **409** naming Settings → Repositories, where the system store's remotes are changed; the URL passes the remote allow-list and the system manifest (`SYSTEM_MANIFEST`, `seed.ts`) is written over an adopted remote's — and `marketplace` `{ id, url?, branch? }` — one call per marketplace the user listed, through the same `addWritableMarketplace` as Settings → Repositories (071; listing none creates none) |
| `/api/system/git` | POST | Scoped git ops (status/branch/stage) |
| `/api/specs` | GET, PUT, PATCH, DELETE, POST | Build Studio's spec API. GET: the tree (`?conversationId=` reads the item stores through its branch); `?path=` an artifact — through the conversation's branch with `&conversationId=`, or a read-only **draft** with `&branch=` (`git show`, validated as a draft branch); `?id=` a feature. PUT `{ path, content, conversationId }` writes, PATCH `{ path, to, conversationId }` renames, DELETE `?path=&conversationId=` removes; POST `{ op, …, conversationId }` the project/folder lifecycle and method binding. Every live read and every write runs on the **conversation's** active branch — see Conventions; a refusal is **400** `{ error, code? }` (`branch_required` when there is none) |
| `/api/specs/run-tests` | POST `{ featurePath, conversationId }` | Run a feature's e2e and write `test-results.md` — on the conversation's branch, against its preview |
| `/api/specs/reconcile` | GET `?branch=`, POST `{ branch, force? }` | A `bos/*` branch's spec reconciliation (093): its state and report (`state: null` when never run); start one — the Supervisor's notice when it builds the preview, or Reconcile again (`force`). Base works out the repositories from the branch's scope; `repos` and a branch that is not `bos/*` are refused (400) |

## Apps

| Route | Methods | Purpose |
|---|---|---|
| `/api/a2ui` | POST `{ mode: "generate"\|"patch", description, surfaceId?, data?, currentComponents? }` | Generate (or patch) a validated A2UI v0.9 operations envelope with BOS's catalog. `data` (generate): a JSON object set as the surface's data model verbatim — the model sees its shape and binds to it |
| `/api/apps` | GET, POST, DELETE (`?id=…[&purge=1][&deleteData=1]`) | Installed apps: list / install (`installItem`; `files` values are a text `string` or `{ "base64": "…" }` for bytes) / uninstall\|purge through the one `uninstallItem` → `{ apps, warnings, keptAgents }`. No restore — uninstall is final (035) |
| `/api/apps/build` | POST | Build & install a project app (`buildItemFromDir`, `src/lib/apps/build-item.ts` — the same function as the `app_build` server tool: `readProjectDir` → esbuild → `installItem`). Needs the conversation's active feature branch; lands in the marketplace it is tied to |
| `/apps/[[...slug]]` | GET | **Serve** an installed item's app files through its `data/system/<id>` item symlink (iframe content; `dist/` if built). A file whose real path leaves the item (a symbolic link out of it) is **403**, never served |

## Services / plugins / marketplace

| Route | Methods | Purpose |
|---|---|---|
| `/api/methods/modules` | GET `?pack=`, POST `{ pack, modules, conversationId? }` | A method's declared modules and selection; save through `setModuleSelection` (reconciles agent roots and installed runtimes at once) — 075 |
| `/api/methods/setup` | GET `?pack=[&conversationId=]`, POST `{ pack, answers: { team, user }, conversationId? }` or `{ pack, op: "install-runtime", store, project?, conversationId }` | A method's setup questions, answers and the homes it governs (079: a user-specs Project, a registered repository, an item) with their runtime state; save (refreshes installed runtimes on the conversation's branch, names the ones it could not — `notRefreshed`); install into one home through the store's write gate — 075/079 |
| `/api/methods/map` | GET `?pack=` | A method's Map — `{ map }`, or `{ map: null }` when its source draws none; 502 when the pack's source answers a map BOS cannot draw; a fork answers its base pack's — 076 |
| `/api/methods/topology` | GET `?pack=&skill=[&store=[&project=]][&conversationId=]` | Inside one workflow — `{ topology }`, null when the source draws none; with `store`, that project's values (400 unless the method governs it with its runtime installed); 404 unknown workflow; 502 malformed — 077 |
| `/api/methods/people` | GET `?pack=[&store=[&project=]][&conversationId=]` | The method's personas and what each runs — `{ people }`, null when the source has none — 077 |
| `/api/methods/customize` | POST `{ pack, store, project?, conversationId, skill, scope: "project"\|"user", edit, dryRun? }` | Change a workflow's customisation in the method's own override layer — `{ file, before, after, notes?, topology }`; dry run writes nothing; 400 bad request / unusable store, 404 not customisable, 409 refused with why, 502 malformed — 078 |
| `/api/methods/releases` | GET `?pack=`, POST `{ pack, op: check\|stage\|activate\|rollback\|discard, version?, conversationId? }` | A method pack's upstream releases (074): status; check the source for the latest; stage + validation report; activate (refreshes installed runtimes on the conversation's branch; `notRefreshed` names the rest — 079); roll back; discard. A `pack` no method is registered under is **404** (nothing is read or written for it); a refused op (no source, not staged, does not validate) is **409** naming why |
| `/api/services` | GET | List services (source + installed). A service is installed and uninstalled with its item: `POST /api/marketplace` `install-item` / `uninstall-item` |
| `/api/services/[id]` | GET, POST | Detail (incl. `corruptedReason`); lifecycle `{ action: "start"\|"stop"\|"restart", reason?, startupTimeout?, shutdownTimeout? }` |
| `/api/services/[id]/config` | GET, PATCH | Config files (`{ name, values, secretsSet }`) + `runtime.json` + `readOnly` + `secretFields`; the manifest's `secretFields` (keys of `<id>.json`) answered blank. Auto-save `{ file, patch }` → `{ ok, values, secretsSet }`, a blank secret keeping the stored value. A damaged config file is a 500 naming it, never written over |
| `/api/services/[id]/logs` | GET | Service log file content |
| `/api/services/[id]/app` | GET | Serves the item's bundled `app/index.html` (404 if none) |
| `/api/services/events` | GET | NDJSON `ServiceRegistryEvent` stream (`?since=` replay) |
| `/api/plugins` | GET, PATCH, PUT | `{ plugins, loadFailures }` (every hook set in run order, and each item whose plugin failed to load); toggle/reconfigure/move one active set `{ pluginId, active?, config?, order? }`; reorder `{ orderedIds }`. A malformed body or a wrong type is a 400, and so is an `order` for an inactive set |
| `/api/plugin/[pluginId]/[...path]` | GET, POST, PUT, DELETE, PATCH | An installed item's plugin routes (`sdk.registerRoute`). For BOS's own pages: a cross-site caller is refused 403, except a GET of a plugin-served app's own files (057) |
| `/api/plugin-events/[itemId]` | GET | **NDJSON** — an item's plugin events for its own app, `?since=<seq>&epoch=<e>`: replay then tail (`hello` / `gap` / `event` lines). 403 cross-site, 404 when the item's plugin is not loaded |
| `/api/marketplace` | GET, POST | GET returns registered marketplaces + catalogue **and `installedItemIds`** (the 035 scan); `op` in `{ add, remove, sync, adopt-spec, install-item, install-skill, uninstall-item }` (`{ id, itemId }` for item ops, `{ itemId, deleteData? }` for `uninstall-item`; `{ url }` for `add` — https or scp-like ssh only, and never one carrying credentials (`https://user:token@…` is **400**, the token not repeated: it would be stored in `marketplaces.json` and sent back by GET); `adopt-spec` also takes `conversationId` — the fork is written on that conversation's active feature branch, required — and returns `{ adopted: { id, storePath, specPath } }`). Every op that takes a marketplace `id` answers **400** before any path is built when the id is not a safe id (`Refused marketplace id "<id>": not a valid marketplace id.` — it becomes the segment `marketplace/<id>`) or names neither one of the user's own marketplaces nor one registered in `config/marketplaces.json` (`Marketplace "<id>" is not registered.`). `install-item` and `sync` answer **409** `{ code: "plugin-consent-required", … }` when an item's server code needs the user's consent, and require `{ trust: true, commit }` on the repeat, where `commit` is the full ID from the 409 — the install's 409 carries the plugin's declared `uses` (`"embeddings"`, `"mcp"` — 062) and the `capabilities` a third-party app declares, which `trust` grants (asked also for an item with no server code, `ships: []` — 035), the sync's `items[]` each carry `addsUses` (065); `sync` returns `{ reloaded, reloadFailures, assets }` — it seeds every installed item whose files changed, so their bundled agents update at once (068), and `assets` lists `{ itemId, conflicts, failures }` for the items whose agents it could not simply replace (an edited one is a queued conflict) |
| `/api/items/move` | GET, POST | Move one of the user's items to another of their marketplaces (071) — the one `moveItem` (`src/system/items/move.ts`), behind the Marketplace's **Move to…** and the agent's `app_move`. `GET ?itemId=&to=` changes nothing and answers `{ itemId, from: { id, label }, to: { id, label }, pushes: { source, target } }` or `{ itemId, refused }`. `POST { itemId, to }` runs it directly on the live repositories and answers `{ ok, itemId, from, to, steps: [{ step, ok, detail? }], failedAt?, state: { inSource, inTarget, installed }, error? }`: **200** moved, **400** refused at `check` (nothing changed — not one of the user's items, unknown/same target, target already has the folder, a feature branch open on the item), **500** stopped at a later step (nothing rolled back; `state` says where the item is) |
| `/api/marketplace/writable` | GET (`?item=`, `?branch=`) | The user's own marketplaces a new app can go in, `{ marketplaces: [{ id, label, itemCount }] }` (071), plus `home` — where `?item=` already lives, or `null` — and `branchMarketplace` — the marketplace `?branch=` is tied to, or `null`. What the chat's branch card and Build Studio read to ask, or not ask, which marketplace |
| `/api/repositories` | GET, POST | Settings → Repositories. GET lists every repository with its git state: the spec stores and registered projects, each of the user's marketplaces (`kind: "marketplace"`, `itemCount`, `removable: true`) and BrowserOS's own source. POST `op`: `detect { path }` (which workflow a checkout uses); `add { kind, id, url?, provider?, label?, workflow? }` — `kind: "marketplace"` clones `url` or creates an empty repo at `user-marketplaces/<id>` (`addWritableMarketplace`, refused before anything is left on disk: a bad or taken id, a remote already added, a duplicate manifest id, item ids that clash with the user's other marketplaces), any other kind registers a project (`registerRepository`); `remove { id, mode: "forget" \| "delete" }` — a marketplace takes `delete` only and is refused while installed items come from it or feature branches are scoped to it. A refusal is **400** with the reason |
| `/api/items` | GET | Installed ITEMS from the one shared scan (035): id, name, facets, origin, `broken`, `hasData`, the number of `agents` it brought, and `uses` — what its plugin declares (`"embeddings"`, `"mcp"`; `[]` without one; 065, 062). The read surface for shapes with no registry of their own — a plugin-only item appears in neither `/api/apps` nor `/api/services` |
| `/api/items/update` | POST | `{ filesystem, from }` — a repository that hosts installed items (a GitFS id, never a path) moved in ANOTHER process, from commit `from`: the Supervisor's promote merging a branch into one of the user's canonical marketplaces (its GitFS id is its folder name). Runs the after-move half of the item update (`updateItemsMovedFrom`, `src/system/items/update.ts`) and answers `{ ok, reloaded, reloadFailures, assets, message? }`; 400 for a missing id or a `from` that is not a commit, 404 for an unknown repository |

See [Service Daemons](apps/services.md) and [Plugin pipeline](plugins/plugin-pipeline.md)
for the underlying architecture.

---

## Assistant / agents
delegate
| Route | Methods | Purpose |
|---|---|---|
| `/api/agent/provider` | GET, PATCH | AI provider config (key **masked**); `tokenCounting` (`auto` / `on` / `off`, null = auto) and, read-only, `countingStatus` (`supported` / `unsupported` / `unknown`) — 022 Amendment A |
| `/api/agent/provider/test` | POST | Test provider connection; `counting`: `{ status: "supported", tokens, endpoint }` / `unsupported` / `failed` (+ `error`) / `off` |
| `/api/compaction?conv=<id>` | GET, POST | GET: the conversation's compaction sidecar (blocks, lock, stats) and `measure` — how its last turn was measured (`counted` with ratio and counts, or `estimated` and why); 404 only when it has neither. POST: form summary blocks now (same-origin only) |
| `/api/assistant/agent` | GET, PATCH, POST | Agents + composed instructions; create. `GET ?list=all` gives each agent its **effective** lists and, for an installed item's copy, `itemDefaults` (the lists the item ships) and `permissionsError` (a damaged overlay) — 068. `PATCH { agentId, body?, useDefaultPrompt?, tools?, skills?, mcp?, deferredTools? }` saves in one write through the one writer: an item copy's permissions go to its overlay (`.permissions.json`), its content to `AGENT.md`. A value of the wrong kind is a **400** naming the field (never dropped), a body that is not JSON a 400, no such agent a 404, a failed save a **500** with its cause. `POST { name, body }` creates; an id an agent already holds is a **409** naming it |
| `/api/assistant/feature-branches` | GET, POST, PATCH, DELETE | GET lists the feature branches that exist, grouped by repository. POST `{ name, scope?, scopeId?, marketplaceId? }` creates one — a thin delegate over `resolveBranchScope` + `startFeatureBranch` (`src/lib/agent/start-feature-branch.ts`); `scope` is `bos-core`, `marketplace-item` (`scopeId` = item id, optional; `marketplaceId` for a new app) or `repository` (`scopeId` = repo id), and the prefix (`bos/` or `prj/`) follows from it. A new app with several marketplaces and none named answers **409** `{ ok: false, ambiguous: { marketplaces: [{ id, label }] } }` — ask the user, then repeat with `marketplaceId`; a contradiction (an existing item's `marketplaceId` that is not where it lives), an unknown id or no marketplace at all is **400**. PATCH `{ conversationId, branch? }` sets or clears a conversation's active branch; DELETE `?name=` deletes one |
| `/api/assistant/conversations/[id]` | PATCH | Rename a conversation / switch its agent (`{ title?, agentId? }`, queue‑serialized metadata patch; messages untouched) |
| `/api/assistant/conversations/[id]/archive` | PATCH | Set/clear a conversation's `archived` flag (queue‑serialized metadata patch); archived conversations are hidden from default lists and read‑only (runs POST returns 409) until unarchived |
| `/api/assistant/conversations/[id]/messages` | GET, PATCH, DELETE | The viewer's transcript `{ messages, alternatives }`; a rating; Delete last turn (answers the same shape) |
| `/api/assistant/conversations/[id]/alternatives` | GET, POST, DELETE | Reply versions (064): read an inactive one, switch the last turn's, delete one — see [assistant API](assistant/api/assistant-api.md) |
| `/api/assistant/conversations/[id]/voice` | GET, PUT | The conversation's voice (066): `{ voice: { engine, id, params?, label, engineLabel } \| null }`; PUT `{ voice: { engine, id, params? } \| null }`, checked against the engine and refused by name (400; 502 when the engine's list fails), 403 for another owner, 404 for no conversation |

> **Owner checks (059).** Every route above that names a `conversationId`, and every `/api/assistant/runs/[runId]/*` route, refuses a caller that does not own the conversation — **403, not 404**. A conversation whose id is `app.<item>.<uuid>` belongs to that installed item; the caller's identity comes from the parent-frame broker's `x-bos-app` header, never from the request body. `GET /api/assistant/runs?all=1` omits app-owned runs entirely. And an item's agent (`visibility: item`) runs only in its own item's conversations: `POST /api/assistant/runs` answers **403** naming the item for any other (062 A-8).
| `/api/assistant/title` | POST | Background conversation title (isolated, sanitized) |
| `/api/assistant/reflect` | POST | Self‑improvement review pass |
| `/api/subagents` | GET, POST, DELETE | Sub‑agent registry. `POST` creates; an id an agent already holds is a **409** naming it (creating never replaces) |
| `/api/subagents/delegate` | POST | Run a sub-agent (**NDJSON** stream). Developer/source edits run on the active feature branch of the conversation the request names (`conversationId`); a request that names a `featureBranch` itself is **400**. Refused with 403 before the stream opens for an item's agent and for an `app.<item>.<uuid>` conversation id (057) |
| `/api/subagents/[id]/abort` | POST | Abort in-flight headless run `<runId>` and its family (ADR-11 cascade). Idempotent: unknown/finished run → `{aborted:false}` |

## Voice

| Route | Methods | Purpose |
|---|---|---|
| `/api/voice` | GET, PATCH | The voice config (the OpenAI key answered blank, `secretsSet: { "openai.apiKey": bool }` saying one is stored; a blank key in a PATCH keeps the stored one — the one masking policy, `src/lib/config/mask.ts`) and the registered engines — each with its cue vocabulary and, for an item's engine, the `settingsNamespace` of its item's settings panel. PATCH merges a patch — a refused value is a 400, a file that cannot be read or written a 500 with its cause; a damaged `voice-config.json` is never read as defaults |
| `/api/voice/tts` | POST | Synthesize one segment `{ text, cues?, voice?, stream? }` — with the VOICE's engine when there is one (066), else the active one — or route it to an active audio sink, which is chosen before synthesis and gets a whole clip (070 FR-008). With `stream: true` (070), when the engine can stream in its current configuration and no sink is active, the answer is `application/x-ndjson`: a `format` line (`sampleRate`, `channels`, `encoding: "pcm16"`), `audio` lines (base64 PCM, any byte count), and one final `end` (`durationMs`, `bytes`, computed by core) or `error` (the engine's words); closing the stream aborts the engine. Otherwise JSON as before, told apart by content type. `stream` with `_bypassEngine` is a 400. A stored voice param in its earlier form is accepted and handed to the engine in today's form (070 FR-018). A voice the engine cannot honour is refused, never spoken in another: 400 (malformed, a param undeclared or out of range, `language`), 422 (the engine takes no voice), 503 (not installed) — the last two with `voiceFailure: true`; and 422 when the engine's server no longer has the voice (an engine's error named `VoiceNotFoundError`, 067 — from `speak` or `stream`) — with `voiceFailure: true` only for a conversation's voice |
| `/api/voice/stt` | POST | BOS's one speech recognition (066 FR-019): multipart `audio` (a recording's bytes) or `path` (a recording in Files, `.wav .mp3 .flac .ogg .webm`, ≤ 10 MB) → `{ transcript }` from the STT server in Settings → Voice. Refusals `{ error, name }`: 400/404/413 `TranscribeRefusedError`, 503 `SttNotConfiguredError` (no STT URL — nothing read or asked), 502 `SttServerError` (the server's status and body, or its URL and why it was not reached). Dictation, Settings' clone dialog and `__bos.voice.transcribe` all use it |
| `/api/voice/interrupt` | POST | `{ engine? }` — tell the engine that was speaking (default: the active one), and a sink, to stop; 404 for an engine not installed |
| `/api/voice/voices` | GET, POST | The voice library (066): GET `?engine=&usage=1` → `{ engines, settings }` — every engine that takes a voice with its params, capabilities, voices and `cues` (067; an engine down carries its `error`; `usage` is Settings-only), and `settings`, what Settings → Voice speaks with (067); POST clones `{ engine, label, transcript, audio: { path } \| { path, bytes, mimeType? } }` — bytes saved to the VFS first, the engine's refusal word for word |
| `/api/voice/voices/settings` | GET | What Settings → Voice speaks with (067): `{ settings: { engine, engineLabel, voice: { id, label } \| null, cues, error? } }` — the global engine, its listed default voice, the cues the global voice is taught |
| `/api/voice/voices/[engine]/[id]` | DELETE | Delete a cloned voice through its engine's `deleteVoice` — Settings any, an app only its own (066 C-9); 422 when the engine's `capabilities` switch delete off in its current configuration (070 FR-017) |
| `/api/voice/status` | GET | The active engine's own readiness (Settings → Voice "Check") |
| `/api/voice/presence` | POST | The presence window's lease (036) |
| `/api/voice/claims/renew` | POST | `{ claimIds }` → `{ renewed, unknown }`: the desktop's speaker renews the speech claims it holds (061). Another caller's claim is a 403 |
| `/api/voice/claims/settle` | POST | `{ claimId, messageId, outcome: spoken\|stopped\|failed, error? }` — one message's speech is over; answered `{ already }` when it was settled before (061) |

`POST /api/assistant/runs` takes `speak: true` to have the run's replies spoken, and answers
with `claimId` (null when voice output is off). Every assistant message of a chat run then
settles exactly once — see [voice mode](features/voice-mode.md#speech-settlement--decided-on-the-server).

## Memory / skills

| Route | Methods | Purpose |
|---|---|---|
| `/api/memory` | GET, POST, DELETE | Curated memory (`{user, memory}`; add/replace/remove) |
| `/api/skills` | GET, POST, DELETE | Skill CRUD (+ scripts/references) |
| `/api/skills/improve` | POST | GEPA‑lite skill improvement |
| `/api/skills/curator` | POST | Archive stale agent‑created skills |

## MCP / docs / data isolation / dev harness

| Route | Methods | Purpose |
|---|---|---|
| `/api/mcp` | GET (`?probe=`), POST, DELETE | MCP server list + probe |
| `/api/mcp/tools` | GET (`?find=` / `?server=` / `?server=&tool=`, all with `agent=`), POST `{ server, tool, arguments, agent }` | The MCP gateway for an agent: search, list, schema, call. `agent` is required — **400** without it (062 A-10); an agent no one has is refused, never allowed every server |
| `/api/mcp/ui` | GET (`?server=&uri=&agent=`, all required) | Read an MCP app's `ui://` resource (MCP Apps) |
| `/api/mcp/ui/call` | POST `{ server, tool, arguments, agent }` | Proxy a framed MCP app's `tools/call` to its own server |
| `/api/docs` | GET | Read‑only project docs tree (`docs/usage` + `docs/dev`) — **markdown only** |
| `/api/docs/asset/[...path]` | GET | The images a docs page embeds, by docs‑root‑relative path (`assets/foo.png`) |
| `/api/datafs` | GET | Filesystem isolation capabilities/methods |
| `/api/dev-harness` | GET, POST | Dev‑harness config + test probe |

## Integrations

The full route tree (OAuth, credentials, polling, webhooks, Telegram) is in
[integrations](integrations.md). The one an item calls:

| Route | Methods | Purpose |
|---|---|---|
| `/api/integrations/[id]/services/[serviceId]/invoke` | POST | Invoke one adapter method: `{ method, args }` → `{ result }`, or `{ error: { code, message, scope? } }` — 404 `unknown_service`/`no_adapter`/`unknown_method`, 403 `scope_disabled`, 401 `auth_failed`, 400 `config_invalid`/`bad_request`. The assistant's tools call the same invoke in‑process (`invokeAdapterMethodDirect`) |

## Web proxy

| Route | Methods | Purpose |
|---|---|---|
| `/api/proxy/[[...path]]` | GET | Browser‑app proxy (path‑based; HTML/CSS rewrite; SSRF guard) |

---

## Supervisor (separate process, not Next.js)

Served by `tools/supervisor/supervisor.mjs` on the public port at `/__supervisor`:
`state`, `branches`, `preview-changes` (alias `next-changes`), `logs`, `pin`, `begin`,
`build`, `activate`, `promote`, `stop`, `discard`, `push`, `items/relink` (POST
`{ from, to }` — after an item move, rewrite the data clones' install links from
its old folder to its new one; both must be inside canonical `user-marketplaces/`).
There is **no `rollback`** endpoint (deferred;
every promote leaves a `bos/v<timestamp>` tag as the anchor for it). See
[Live version control](self-modification/live-version-control.md).

---

## Conventions

- **Secrets never leave the server:** `/api/agent/provider` and `/api/config` blank
  secret fields; the OpenAI proxy keeps the real key server‑side.
- **VFS jail:** `/api/fs*` only touch `data/vfs` — never BOS source.
- **The server resolves the feature branch.** A request names its
  **conversation** — the `x-bos-conversation` header on `/api/fs*`, a
  `conversationId` query parameter where a navigation cannot set headers
  (`/api/fs/raw`, `/api/fs/download`), a `conversationId` field or parameter on
  `/api/specs`, `/api/specs/run-tests`, `/api/specs/history`, `/api/methods/*` and
  `adopt-spec` — and the server reads that conversation's active branch
  (`requestBranch`, `src/lib/specs/request-branch.ts`; 005 FR-012, 038 FR-014). No request names the
  branch it writes on: the `x-bos-feature-branch` header and the `branch`
  parameter that once did are gone, because any request could then write, read
  and delete on any branch. A request with no conversation, or one with no
  branch, has no branch — a write is refused, a read sees the base checkout.
- **Streaming:** `/api/subagents/delegate` is NDJSON.
