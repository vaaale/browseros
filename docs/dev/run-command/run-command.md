# Command execution (`run_command`)

Sandboxed shell/code execution for the assistant and sub-agents. Replaces the old
unsandboxed `runBash` tool. Off by default; enabled in **Settings → Command
Execution** (the `run-command` config namespace).

Implementation: `src/lib/system/run-command.ts`. Tool id: `run_command`
(`context: "both"`).


## Dirt attribution — every tree a promote merges into

In bastion mode the backend is forced to `local` (the user's container IS the
sandbox), so a command can edit any git working tree in it. Each run is
bracketed with `git status --porcelain` and the DELTA is attributed to that
command, reported in its own tool result — to the actor that caused it, on its
next step, rather than to a human hours later at promote time.

**Which trees** is `watchedTrees()` (`src/lib/system/watched-trees.ts`): BOS's
own checkout, `data/user-apps`, and every writable spec store — i.e. every repo
a promote merges into. It used to be BOS's checkout alone, and `data/` is
gitignored there, so edits under `data/user-apps` produced zero porcelain lines:
seventy-four commands edited an installed item in place that way and the guard
saw none of them. That dirt is what made `git merge` refuse during a promote.

The warning differs by tree kind (`DirtyTree.kind`, required — a tree described
as the wrong kind sends the agent to clean one it never touched): BOS's checkout
says "undo it, work in /workspace"; a coupled repo says these edits are outside
any feature branch, that a promote commits tracked ones onto its default branch
and an untracked collision stops the merge, and that real work belongs on the
branch.

## Backends

- **`docker` (recommended):** each `(browser-session, agent)` gets its own
  long-lived container, started on first use and kept alive for the session,
  reaped after ~15 min idle. Commands run via `docker exec`. Hardening: non-root
  `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges`,
  `--pids-limit`, `--memory`, `--network none` (unless enabled). Containers are
  labeled `bos.run-command` and torn down on server exit (`installShutdownHooks`).
- **`local`:** runs directly on the host — only sensible when BOS *itself* runs in
  a container. No rootfs isolation; still gated behind `enabled`.

A `bwrap` (unprivileged Linux namespaces) backend can slot in behind the same
interface later.

## Workspace = the VFS

The container's `/workspace` is bind-mounted from a **VFS folder** (default VFS
path `/workspace` → `data/vfs/workspace`, resolved via `os/vfs.ts` `hostPath()`).
So files the agent writes (via `file_write` to that path or via the sandbox) and
command **outputs** appear in the **Files app**, and `file_write` + `run_command`
share one filesystem. Only `/workspace` (+ a tmpfs `/tmp`) exist in the sandbox —
other VFS folders like `/Documents` are NOT mounted.

**That containment is the DOCKER backend's, and production does not use it.** In
bastion mode the backend is forced to `local` (the user container *is* the
sandbox), which means commands run directly in the BOS container with the whole
filesystem reachable — **including BOS's own git checkout at `/app`**. The
isolation argument still holds between users; it does not hold between an agent
and the running source.

This has cost a promote. An agent debugging an item's e2e ran
`cd /app && npx playwright test --config okf-item-pw.config.ts`, leaving an
untracked file in the base checkout; hours later the Supervisor's pre-flight
refused to promote over it, naming a file nobody remembered creating.

Two things follow, both implemented:

- the tool's **description** no longer claims a containment the local backend
  does not provide, and names `/app` as off-limits — an agent steers by the
  description, so a false one is a defect;
- a local-backend command that leaves BOS's checkout dirtier than it found it
  gets a **warning appended to its own result**, naming the paths
  (`src/lib/system/repo-dirt.ts`). The DELTA only: a developer's checkout is
  legitimately dirty while they work, and a warning that fires every time is one
  nobody reads. The actor that caused it is the only one who still knows what it
  was doing and can undo it.

## Shell & skill scripts

All commands run through `bash -lc`, so `python3`, `node`, `pip3`, `ffmpeg`,
`libreoffice`, etc. work directly. Pass **`skill=<id>`** to stage that skill's
bundled files into `/workspace` first, so a `SKILL.md` command like
`python3 scripts/office/unpack.py` resolves as-written (see `stageSkillFiles`
in `skills/store.ts`).

## Watchdogs

- **Idle timeout** (default 120s): kills a command that produces no output for that
  long (catches hangs while allowing long-but-progressing work).
- **Max timeout** (default 600s): hard cap on total runtime.
- Output is merged (stdout+stderr) and capped (~8 MB buffered, tail truncated).

Settings store timeouts in **seconds**; the executor converts to ms.

## Surfaces & session key

- **Main chat:** `RunCommandActions.tsx` → `POST /api/system/run-command` with the
  browser session id (`getSessionId()`) + `agentId`; sandbox key = `${session}:${agent}`.
- **Sub-agents:** `run_command` is injected **per delegated run** in `runner.ts`
  (`makeRunCommandTool`) with `${getLogContext().sessionId}:${agentId}` — so
  parallel sub-agents get separate containers.

## Google Workspace CLI (`gws`) inherits the connected account

The BOS user image installs `@googleworkspace/cli`, and the **local backend**
injects `GOOGLE_WORKSPACE_CLI_TOKEN` into every child's environment
(`googleWorkspaceCliEnv()` in `run-command.ts`), minted per invocation from the
`gsuite` integration via `getOAuthManager().getValidToken("gsuite")` — which
refreshes when the token is within 60 s of expiring. So `gws` works with no
`gws auth setup`, no `gws auth login` and no second consent:

```
gws gmail users labels list --params '{"userId":"me"}'
gws calendar events list --params '{"calendarId":"primary"}'
```

That env var is first in `gws`'s auth precedence, ahead of its own credential
store — verified against the shipped binary: with it unset `gws` fails locally
("No credentials provided"); with it set it goes straight to the Google API.

Three properties worth knowing:

- **Scopes are whatever the integration asked for** (Gmail, Calendar, Contacts,
  Photos, `drive.readonly` + `drive.file`). `gws sheets|docs|slides|admin …` will
  get a **403** until those scopes are added to the gsuite manifest and
  re-consented. `drive.file` also means `gws` can only *write* Drive files it
  created itself.
- **Not connected → no variable at all**, so `gws` reports its own "not
  authenticated" instead of failing on a broken token. A missing integration, a
  missing `refresh_token` and a rejected refresh are all just "no token", never an
  error that breaks the command.
- **The docker backend deliberately gets no token.** `gws` isn't in the sandbox
  image, and `docker exec -e VAR=<token>` would put a live bearer token in argv
  where `ps` on the *host* can read it. Production never takes that path: in
  bastion mode the backend is forced to `local` because the user container **is**
  the sandbox.

Note this is ambient: every command the agent runs inherits the token, and
anything in the container can read it from `/proc/<pid>/environ`. That is an
accepted trade for a single-user container in which the agent already executes
arbitrary code — a per-invocation wrapper would narrow it if that ever stops
being true.

## The sandbox image

`docker/run-command/Dockerfile` builds `browseros/run-command:latest` (the default
image): Debian + a Python **virtualenv** on PATH (so `pip install` works without
PEP 668) with `ipython`/`markitdown[pptx]`/`Pillow`/`python-pptx`, Node +
`pptxgenjs`, LibreOffice, and poppler. `NODE_PATH` is set so `require('pptxgenjs')`
resolves for scripts in `/workspace`. Build:

```
docker build -t browseros/run-command:latest docker/run-command
```

The image must carry whatever runtimes your skills need; point Settings → Command
Execution → Docker image at a custom image if you need more.

### markitdown is pinned, and carries a PDF plugin

`markitdown` is the one package in that list installed at an exact version
(`==0.1.8`), in **both** this Dockerfile and the root one. Alongside it goes
`docker/run-command/markitdown-pdf-plugin` — a markitdown plugin that routes
each PDF page to the extractor that reads it correctly.

markitdown 0.1.6–0.1.8 picks one extractor for a whole document: if any page
looks like a table, *every* page goes through pdfplumber, which infers word
breaks from glyph geometry and fuses prose into
`Wedescribethearchitectureandablationsof`. The plugin keeps pdfplumber for
table pages and re-extracts the rest with pdfminer. Its README has the full
history (upstream PR #1612, where the regression arrived inside a memory fix).

Two things make this easy to break silently:

- **Plugins are opt-in on markitdown's CLI.** `file_to_markdown` passes `-p`;
  without it the plugin is installed and completely inert.
  `tests/assistant/file-to-markdown-plugins.test.ts` guards the flag.
- **markitdown only *warns* when a plugin fails to load.** The plugin imports
  two private names from markitdown, so an unpinned upgrade could break the
  import and quietly restore the fused output. That is what the pin is for —
  moving it means re-running `npm run test:python` against the new version.

When upstream fixes the routing,
`test_builtin_converter_still_has_the_regression_this_plugin_corrects` starts
failing, and the plugin and the pin can both be dropped.

**The fix has two halves, because page routing alone only got 56% of it.** A
page containing a table keeps pdfplumber, and markitdown rebuilds that whole
page from one word grid with a hardcoded 3pt word gap — so prose beside a
table is fused by the same call the table needs. The second half therefore
leaves upstream's rendering untouched and re-splits only the fused tokens in
it, against a font-relative word list for the same page, and only where a
token is exactly the concatenation of consecutive words on one line.

On the 28-page report this was built for, end to end through the CLI: **918
fused runs → 2**, with markdown table rows unchanged at 326 either way. That
last number is the safety property — the repair never re-renders a table, so
it cannot damage one. The plugin README records the two plausible-looking
alternatives that are actually worse, including that pdfplumber's line-based
table finder matches architecture diagrams as tables on that document.

**The plugin also emits section headings.** Neither extractor produces a `#`,
so that same report came out with zero headings. Its `2.1 Attention` looked
exactly like body text, and the Knowledge Base ingest, which slices chapters
between headings, had no boundary to cut at. The plugin reads each page's font
sizes and weights while the page is open. A section title is a short line set
noticeably larger and/or bolder than the body (the most common size). Its level
comes from the section **numbering** (`2` → `#`, `2.1` → `##`) rather than from
font-size rank, which LaTeX's body-sized `\subsubsection` breaks. The plugin
then prefixes the matching whole lines of either extractor's output.

Body-typography lines (list items, equations, table cells) and captions never
become headings. When it is in doubt, the plugin leaves a line unmarked. On the
report: 0 → 19 headings, and the rest of the output is unchanged. The rules,
thresholds and known limits are in the plugin README, under "Section headings".
