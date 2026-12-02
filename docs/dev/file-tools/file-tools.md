# File tools — the agent's VFS surface

The eleven `file_*` tools are how an agent reads and writes the **user's virtual
file system**. They are the most-called tools in BOS and the ones a change is
most likely to break subtly, because a VFS path is not just a path: depending on
where it points, the same call can hit a plain directory, a git-backed spec
store coupled to a feature branch, or a read-only overlay.

This page is the reference for that behaviour. **Read it before adding a file
tool, changing one, or changing anything under `src/os/vfs.ts`.**

| | |
|---|---|
| Implementation | [`src/lib/assistant/tools/server/files.ts`](../../../src/lib/assistant/tools/server/files.ts) |
| VFS core | [`src/os/vfs.ts`](../../../src/os/vfs.ts) — mount dispatch, path jail, atomic writes |
| Feature scope | [`src/lib/specs/feature-context.ts`](../../../src/lib/specs/feature-context.ts) |
| Capabilities | [`src/lib/agent/capabilities-registry.ts`](../../../src/lib/agent/capabilities-registry.ts) (group `files`) |
| Tests | `tests/assistant/file-tools/_contract.ts` + the three `file-tools-*.test.ts` files |
| User-facing | [Working with your files](../../usage/file-tools/working-with-your-files.md) |

---

## 1. The one structural rule

> **Every VFS tool is a server tool.** There is no frontend file tool, and
> adding one is a bug.

A frontend tool is dispatched to an attached browser and executed there. That is
correct for things that only exist in a browser — opening a window, changing the
wallpaper, rendering a preview. It is wrong for the VFS, for one decisive
reason: **a frontend tool cannot run without a browser.**

`headlessGate()` ([`src/lib/agent/subagents/ephemeral-tools.ts`](../../../src/lib/agent/subagents/ephemeral-tools.ts))
filters a headless run's allowlist down to server-executable tools, because
`awaitFrontendResult` is hard-wired to `{kind:"timeout"}` when no page is
attached. So a frontend-execution file tool is silently unavailable to every
headless agent — Build Studio, the self-heal spine, the scheduler, any
`runLocalHeadless` sub-agent.

This is not hypothetical. The six CRUD tools were frontend tools until they were
moved, and the consequences were:

- **EHS-0026.** A self-heal run on the production box made 69 tool calls over
  2.3 hours — 37 × `file_search`, 12 × `web_search`, and `file_write` *never
  once*, because the gate had stripped it while `find_tools` (which reads the
  persisted `AGENT.md`, not the enforced gate) kept advertising it. The agent
  was reaching for a tool it could not call, and had no way to learn that.
- **A class of self-heal case that could not be fixed at all.** Fixing BOS core
  requires creating `spec.md` files; with no `file_write`, a headless run
  structurally could not.
- **A bridge that fixed half of it.** ADR-12 added
  `bridgeEphemeralFrontendTools`, which swapped the declared frontend VFS tools
  for server-side equivalents — but only for **ephemeral** agents. Named
  headless agents, which is what Build Studio is, kept the hole.

The move deleted the bridge rather than widening it. One implementation, server
side, for every caller.

### What the browser round-trip actually was

Worth stating plainly, because "it was a frontend tool" sounds like it did
something in the frontend. It did not. The handler was:

```ts
file_write: async ({ path, content }, { conversationId }) => {
  await fsClient.scoped(conversationId).write(String(path), String(content));
  return `Wrote ${path}.`;
}
```

`fsClient.scoped()` issues a `fetch` to `/api/fs`, whose route handler is a thin
wrapper that binds the feature scope and calls `vfs.writeText`. So the work
always happened on the server; the browser was a relay. The tools were frontend
tools for historical reasons only — they predate the server tool layer by about
two weeks (`frontend-declarations.ts` 2026-07-10, `server/files.ts` 2026-07-26).

`/api/fs` still exists and is still the right thing for **UI** code — the Files
app uses it. It is simply no longer on the agent tool path.

---

## 2. The tools

All eleven live in `fileTools()` and are spread into `assistantTools()`. Every
one is wrapped by `serverTool()`, so **`execute()` never throws**: a failure
comes back to the model in-band as `Error: <tool>: <message>`.

### 2.1 CRUD

| Tool | Parameters (required in **bold**) | Returns on success |
|---|---|---|
| `file_list` | `path` (default `"/"`) | JSON array of `{name, path, type, size}` |
| `file_read` | **`path`** | the file's text |
| `file_write` | **`path`**, **`content`** | `Wrote <path>.` |
| `file_mkdir` | **`path`** | `Created folder <path>.` |
| `file_delete` | **`path`** | `Deleted <path>.` |
| `file_rename` | **`path`**, **`to`** | `Renamed <path> to <to>.` |

Behaviour that is **contract**, not incidental:

- **`file_list` strips `modified`.** `VfsEntry` carries an mtime; the tool drops
  it. A per-call-varying timestamp turns every listing into a cache-buster and
  pure diff noise in conversation replay. Do not add it back.
- **`file_list` sorts directories first**, then by name (from `vfs.list`).
- **`file_write` creates missing parents** (`writeFileAtomic` does
  `mkdir -p` on the dirname) and **overwrites**, never appends.
- **`file_write` is atomic** — temp file in the same directory, `fsync`, then
  `rename` over the target. This is the discipline DataFS hardlink isolation
  depends on; a plain `writeFile` here breaks clone isolation.
- **`file_mkdir` is recursive and idempotent.** Agents re-issue it freely.
- **`file_delete` is recursive** for folders, and **refuses the VFS root**.
- **`file_rename` creates the target's parent** and **refuses to cross a mount
  boundary** (see §4).
- **Missing paths are errors, not empty values.** `file_read` on a missing file
  reports ENOENT; it does not return `""`. `file_list` on a missing directory
  errors; it does not return `[]`. A swallowed error that yields a plausible
  value is the worst failure mode this codebase has (AGENTS.md §1.2) — an agent
  told a file is empty will happily overwrite it.
- **A failure names the VFS path, never the host path.** Node's own error says
  `ENOENT: no such file or directory, open '/home/…/data/vfs/references/x.md'`;
  an agent shown that took the host path to `file_read`, which §3.1 then
  refused, and a workflow step stalled on it. Every exported `vfs.*` operation
  runs through `atVfsPath` (`src/os/vfs.ts`), which re-raises a filesystem error
  via `fsErrorAt` (`src/os/fs-error.ts`) as
  `ENOENT: no such file or directory, open '/references/x.md'` — same `code`
  (so `/api/fs` still answers 404), the original kept as `cause`. `readStream`
  opens its file before streaming, so a missing one is reported the same way
  rather than as a later `error` event; `writeStream` reports through `done`. `skill_read_file` does the same
  in its own namespace: `'references/x.md' in skill "<id>"`.
- **A real on-disk path is rejected before any of this applies** — it is a
  namespace error, not a missing file, and says so. See §3.1.

### 2.2 Structural edits

| Tool | Parameters | Notes |
|---|---|---|
| `file_edit` | **`path`**, **`find`**, **`replace`** | `find` must occur **exactly once**; 0 or >1 is an error, not a guess |
| `file_patch` | **`path`**, **`hunks[]`** of `{find, replace}` | Ordered, all-or-nothing; each hunk must be unique *when it applies* (a later hunk sees earlier results) |

Prefer these over read-modify-`file_write` for edits to an existing file: they
fail loudly on an ambiguous match instead of silently rewriting the wrong
region, and `file_patch` never leaves a half-applied file.

### 2.3 Search

| Tool | Parameters | Scope | Bound |
|---|---|---|---|
| `file_search` | **`path`** (dir), **`query`**, `glob` | subtree walk, case-insensitive, `SEARCHABLE_EXT` only | 5 000 files / 200 matches |
| `file_grep` | **`path`** (file), **`pattern`**, `ignoreCase`, `context` | one named file, any extension | 200 matches, 200 chars/line |
| `file_glob` | **`path`** (dir), **`pattern`** | subtree walk | 20 000 files / 500 results |

`file_search` and `file_grep` are deliberately two tools (043-file-grep) —
see [actions & tools](../assistant/actions-and-tools.md#content-search-file_grep-one-file-vs-file_search-a-subtree)
for the split and the alias reasoning.

Note the asymmetry, which is intentional and load-bearing: **`file_search`
returns `[]` for a non-directory target** (the walk's `readdir` failure is
swallowed in `walkFiles`), while **`file_grep` errors explicitly**. The silence
is historical behaviour other agents depend on; `file_grep` exists partly to
give the loud alternative.

---

## 3. What these tools do NOT see

`file_*` sees `data/vfs` — the user's sandbox — and nothing else. In particular
it **cannot see BOS's own source**. Every CRUD description says so, and that is
deliberate: an agent that believes otherwise hunts for `src/` in `/Documents`,
finds nothing, and concludes the code is missing.

| To reach | Use |
|---|---|
| BOS's own source (`src/`) | the repo-scoped dev tools, jailed by `src/lib/dev/repo-fs.ts` — reached by delegating to the developer sub-agent |
| A marketplace item's spec | `app_spec_write` / the item spec tools (`tools/server/specs.ts`) |
| A spec store | `/Specs/...` through these tools, under an active feature branch (§5) |

### 3.1 The container-path guard

**All eleven tools** reject a real container path up front, before the `vfs.*`
call, via one shared guard in `files.ts`:

```ts
function rejectContainerPath(path: string): void {
  if (isRealContainerPath(path)) throw new Error(containerPathDiagnostic(path));
}
```

`isRealContainerPath` matches the **full first path segment**, lowercased,
against `CONTAINER_ROOTS` — `home`, `users`, `root`, `app`, `tmp`, `var`,
`worktrees`, `data-clones`, `private`. That set is disjoint from every VFS root
child, so the match can never misfire on a genuine (even nonexistent) VFS path:
`/workspace/...` and `/application/...` are *not* container paths. The set
mirrors `USER_PATH_PREFIX_RE` in `src/lib/self-heal/signature.ts` — **update
both** if the recognized roots change.

`containerPathDiagnostic` names the namespace error and the tool that *can*
reach the target: `app_spec_read` for a marketplace item's spec artifact
(it reconstructs the exact corrected call), `run_command` otherwise.

Why a loud named error rather than the natural per-tool failure:

| Tool | Without the guard | Why an agent can't learn from it |
|---|---|---|
| `file_read`, `file_list`, `file_edit`, `file_patch` | raw `ENOENT` | reads as a typo |
| `file_grep` | `no file at '<path>'` | reads as a typo |
| `file_search`, `file_glob` | `[]` | reads as "nothing matched" |
| `file_mkdir`, `file_write` | **succeeds** — `Created folder /tmp/x.` | reads as *done*, at a path that was never the target |
| `file_delete`, `file_rename` | succeeds, or a raw `ENOENT` | same |

Each of those is a plausible value for a call that was wrong about the
*namespace*, so a capable agent retries the identical call. That is not
theoretical — it is the repeated-failure loop behind two self-heal cases:
**EHS-0026** (the search/edit half) and **EHS-0053** (`file_read`, which looped
on a `/worktrees/bos/...` path while the CRUD half was still unguarded). The
guard is the module's single answer for all eleven; a new file tool must call
it too.

Regression tests: [`tests/assistant/file-container-path.test.ts`](../../../tests/assistant/file-container-path.test.ts)
(search/edit) and [`src/lib/assistant/tools/server/__tests__/files.test.ts`](../../../src/lib/assistant/tools/server/__tests__/files.test.ts)
(CRUD).

---

## 4. The VFS model underneath

`vfs.ts` dispatches every call through a **mount table** before falling back to
plain filesystem behaviour. A tool never needs to know which case it is in —
that is the whole point of the abstraction — but you do, when changing one.

### Mounts

| VFS prefix | Backend | Writable |
|---|---|---|
| `/Specs/<store-id>` | `SpecFS` | as the store's manifest says, **branch-coupled** |
| `/Specs/bos-system-specs` | `SpecFS` | **no** — read-only outright |
| `/Docs` | `DocsFS` | yes, branch-coupled |
| `/Methods/<id>/templates` | `ReadonlyFS` | no |
| everything else | plain `data/vfs` | yes |

Mount *ancestors* (`/Specs`, `/Methods`) are not themselves mounts; `vfs.list`
synthesises their children from the mount table so browsing finds them.

There is **one mount per discovered spec store**, built by `remountSpecStores()`
in `src/lib/specs/spec-mount.ts` from `listStores()` — not a hardcoded list, so a
repository registered at runtime is reachable immediately and a deregistered one
stops being reachable. `ITEM`-owned stores are deliberately excluded: their
content is reached by the `app_spec_*` tools, and a second path to the same
content is the failure mode this subsystem has been burned by most.

This matters more than it looks. An unmounted `/Specs/<id>/…` path does **not**
fail — it falls through to the plain `data/vfs` case and writes a real file
there. While only `user-specs` and `bos-system-specs` were mounted, an agent's
`file_write "/Specs/<repo-id>/changes/x/proposal.md"` silently built a decoy tree
under `data/vfs/Specs/<repo-id>/`, read its own decoy back, and Build Studio —
which reads the real store — reported `Could not load "…"`.

A store whose content root is a **subdirectory** of its repo (`<repo>/openspec`
for a repository bound to OpenSpec) is mounted with `SpecStore.repoOffset`: git
runs at the repo root, content resolves one offset below it, and every commit is
pathspec-scoped to that subtree so a spec save never sweeps in the user's
unrelated source changes.

### The path jail

`resolveSafe()` normalises a POSIX path and refuses anything resolving outside
the root. Traversal is therefore not an escape but a **no-op**:
`/Documents/../../../etc/passwd` normalises to `/etc/passwd` *inside the VFS
root*.

The text is only half of it. A `run_command` sandbox has VFS folders mounted
read-write, so a command can plant `ln -s /home/<user> /workspace/escape`, and
every fs call follows that link. The jail therefore also resolves the path's
**real location** — the symlinks of its existing prefix, for a new file those
of its parent — and refuses it (`Path escapes the VFS root through a symbolic
link: <path>`) when that lies outside the root's own real location. A link
that stays inside keeps working; a link to nothing is refused rather than
written through. `remove` and a rename's source act on the entry and never
follow it, so a planted link can still be deleted. A listing describes a link
out of the root by the link itself, never by its host target.

It is ONE policy, `jailResolveReal` in `src/os/path-jail.ts`, used by the VFS,
every mounted `LocalFS` (`/Specs/*`, `/Projects/*`, `/Docs`, method overlays),
Build Studio's `src/lib/dev/spec-fs.ts` (`tests/os/vfs-symlink-escape.test.ts`)
and the `bos_source_*` repo jail, `src/lib/dev/repo-fs.ts`
(`tests/assistant/bos-source-jail.test.ts`). One limit is stated in the code: a
process that swaps a directory for a link between the check and the fs call is
not covered — Node offers no `openat2(RESOLVE_BENEATH)`.

### Cross-mount renames

`vfs.rename` refuses when the two paths resolve to different backends (or one is
mounted and the other is not) — `Cannot rename across a VFS mount boundary`. A
git-backed store and a plain directory are not one filesystem, and a silent
`fs.rename` between them would corrupt. Refusing is the correct behaviour;
a future "copy then delete" implementation must be an explicit, separate tool.

### Canonical subpaths

`Documents/Chats` is rooted in `BOS_CANONICAL_DATA` rather than the per-version
data dir, so conversation history written while viewing a preview survives that
preview's clone being discarded. Anything else added to `CANONICAL_SUBPATHS`
gets the same treatment.

---

## 5. Feature scope — the rule most likely to be got wrong

**Every tool in `files.ts` must run its VFS work inside `inScope(ctx, …)`.**

```ts
function inScope<T>(ctx: ToolContext, fn: () => Promise<T>): Promise<T> {
  return withFeatureScope({ conversationId: ctx.conversationId }, fn);
}
```

`withFeatureScope` binds the calling conversation into an `AsyncLocalStorage`
that `getActiveBranch()` reads. `SpecFS` resolves its root from it through
`src/lib/specs/branch-route.ts` — the SAME route Build Studio's spec API takes
([Build Studio](../build-studio.md) → "One route, two doors"):

- **Write, branch active** → the branch's copy of the store (the Supervisor's
  mount, or without one a worktree of the store on the branch) — never base.
- **Write, no branch** → `BranchRequiredError` ("…needs an active feature
  branch…", code `branch_required`). Refused, never redirected to base.
- **Write, non-writable store** → `StoreReadOnlyError`, *regardless of branch*.
  A branch is not a way into `bos-system-specs`.
- **Write, a store the branch does not couple** → `StoreNotOnBranchError`.
- **Write, a loose file at a Project store's root, or into `.git`** → refused.
- **Read, branch active** → the branch's copy; base only when the branch has
  none of this store (a store it does not couple, a read-only store, or —
  without a Supervisor — a branch not yet cut in it). A copy that should be
  there and is not (a missing mount, a failed `begin`) FAILS the read, naming
  the branch and the cause.
- **Read, no branch** → base checkout.

A tool that forgets the wrapper does not fail loudly. It gets the *silent* half
of the failure matrix: every `/Specs` write is refused for want of a branch
even though the conversation has one, and every `/Specs` read quietly resolves
to base — so the branch's content is simply invisible. That is why the
wrapper is a shared helper rather than a line repeated eleven times.

The scope is **per conversation**, never a process global. `ctx.conversationId`
is the only channel an agent tool has — and the only one a request has too: the
`/api/fs*` routes read the `x-bos-conversation` header (or `?conversationId=`),
and the server resolves that conversation's branch. `FeatureScope.branch` is
bound by server code only; the `x-bos-feature-branch` header that once let a
request name a branch outright is gone (005 FR-012).

Writes through `SpecFS` are **debounced and auto-committed** (2 s) on the
feature branch, with a startup sweep recovering anything left uncommitted by a
crash. A tool does not manage that and must not try to.

---

## 6. Execution semantics

**Errors are in-band.** `serverTool()` catches and returns
`` `Error: ${name}: ${e.message}` ``. Do not add a `try/catch` inside a tool body
to produce a friendlier message unless you are adding *information*; swallowing
the cause is banned (AGENTS.md §1.2).

**Parallel safety is an allowlist.** Wrap a tool in `parallel()` only if it is
safe alongside a copy of *itself* and alongside its neighbours.

| Parallel-safe | Sequential |
|---|---|
| `file_list`, `file_read`, `file_search`, `file_grep`, `file_glob` | `file_write`, `file_mkdir`, `file_delete`, `file_rename`, `file_edit`, `file_patch` |

Readers are stateless; two concurrent writes to one path are exactly the race
the split prevents. **Never mark a writer parallel-safe.**

**Gating.** Ids come from the capability registry (group `files`). All eleven
are `context: "both"` — one id on both the main-chat and delegated-sub-agent
surfaces. `file_delete` is additionally in the destructive-tools list.

---

## 7. Recipe — adding a VFS tool

1. **Implement it in `files.ts`.** `serverTool(name, description, schema(...), fn)`,
   with the body wrapped in `inScope(ctx, …)`. Wrap in `parallel()` **only** if
   it is read-only.
2. **Never declare it in `frontend-declarations.ts`.** §1. A tool declared in
   both places is shadowed by registry spread order — a bug whose symptom is
   "works in chat, times out in Build Studio".
3. **Add a capability** in `capabilities-registry.ts`: group `files`,
   `context: "both"`, a real description, and `aliases` for vocabulary a user
   would plausibly use. Add to the destructive list if it destroys data.
4. **Go through `vfs.*`, never `fs.*`.** Reaching for `node:fs` bypasses the
   mount table, the path jail, and atomic writes in one move. If you need a host
   path for a genuine reason (bind-mounting a sandbox), `vfs.hostPath()` is the
   only sanctioned way and it still jails.
5. **Add a scenario to `tests/assistant/file-tools/_contract.ts`**, not a
   bespoke test — §8.
6. **Update this page and the [usage page](../../usage/file-tools/working-with-your-files.md).**

### Things that are not new tools

- A new *spec* operation → the spec/item tools, or `applyWorkflowEdit`. There is
  exactly one structural spec-edit function.
- A new *source* operation → the repo-scoped dev tools.
- "`file_write` but for binary" → `vfs.writeBuffer` exists; a tool would need a
  transport for bytes the model cannot produce. Think before adding it.

---

## 8. Testing

The three test files share **one** scenario suite, on purpose:

```
tests/assistant/file-tools/_contract.ts       the scenarios + the driver interface
tests/assistant/file-tools-server.test.ts     drives fileTools()
tests/assistant/file-tools-frontend-path.test.ts   drives /api/fs (the Files-app path)
tests/assistant/file-tools-parity.test.ts     declarations, gating, parallel-safety
```

Why shared: the claim these tests exist to defend is one of **equivalence** —
the agent path and the UI path must touch the VFS identically. Two
independently-written suites can both pass while testing different things, which
is how a migration loses a branch-coupling rule with nothing going red.

**A driver adapts calling conventions only.** It maps `(op, args,
conversationId)` onto its implementation and normalises the outcome. It must
never reimplement a rule the tool owns — no path normalisation, no scope
resolution, no error classification — or a scenario will pass against an
implementation that does not enforce it.

Adding a scenario covers both paths at once. The environment helper
(`setupScenario`) gives you a sandboxed data dir, real `SpecFS` backends mounted
at the real `/Specs/...` prefixes, and `setActiveBranch()` to move in and out of
a feature context.

Two traps it already handles, which will bite a new scenario written from
scratch:

- **`ensureSystemMounts()` latches per worker.** `setupScenario` calls
  `vfs.list("/")` *first* so the production registration fires and latches, then
  re-registers over it. Registering first just gets overwritten, and the
  scenario silently runs against the real spec root.
- **`ensureVfs()`'s `seeded` flag also latches per worker.** In a worker that
  already ran a VFS test, `Documents`/`Pictures`/`Desktop` are never created for
  *your* data dir. Never assert on the seeded tree; create your own marker.

Cleanup unregisters the mounts — Playwright reuses workers across files, and a
mount pointing at a deleted temp dir surfaces as an inexplicable failure
somewhere else.

---

## 9. Related

- [Actions & tools](../assistant/actions-and-tools.md) — the tool layer overall
- [Virtual file system](../os-shell/virtual-file-system.md) — the VFS itself
- [Sub-agents & delegation](../assistant/sub-agents-and-delegation.md) — headless runs
- [Self-healing](../self-healing/self-healing.md) — EHS-0026's home
- [Testing](../testing.md) — suite conventions
