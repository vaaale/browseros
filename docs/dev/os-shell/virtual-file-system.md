# OS shell: the Virtual File System (VFS)

`src/os/vfs.ts` is the user's sandboxed storage, rooted at `data/vfs`. **It is not
BOS source** — it can never see or edit the repo.

---

## Module (`src/os/vfs.ts`, server‑only)

Rooted at `dataDir()/vfs` with `resolveSafe()` refusing path escapes — by `..`
and through a symbolic link: a path whose real location leaves the root is
refused, by the one jail every directory-rooted backend uses
(`src/os/path-jail.ts`; see [file tools → the path jail](../file-tools/file-tools.md#the-path-jail)).
Exposes:

`list` · `stat` · `readText` · `readBuffer` · `writeText` · `writeBuffer` ·
`readStream` · `writeStream` · `mkdir` · `remove` · `rename` · `hostPath`.

Seeds `Documents`, `Pictures`, `Desktop` on first use. Paths are POSIX‑style and
absolute within the root (e.g. `/Documents/a.txt`). A `VfsEntry` is
`{ name, path, type: "file"|"dir", size, modified }`.

`list` is a snapshot taken while other writes run. Every write is atomic — a temp
file in the target's own directory, renamed into place — so a listing can see a
name that is gone a moment later. Such an entry is **left out** (it is no longer
in the directory); any other failure to stat an entry fails the listing. Both
listings — the plain VFS path and a mounted `LocalFS` — share
`src/os/fs/dir-entries.ts` for exactly this.

`readStream`/`writeStream` exist so large files never have to be buffered whole
in memory (e.g. serving/accepting a multi-hundred-MB file). `writeStream`
returns `{ stream, done }` — always await `done`, not the stream's own
`finish` event: for an unmounted path the write goes to a temp file first and
`finish` fires before the atomic rename over the real target, so `done` is
what actually means "durably persisted at this path" (same write-temp-then-
rename discipline as `writeFileAtomic`, just spread across a stream). A mounted
path (`/Specs`, `/Docs`, `/Methods/<id>/templates` — `FSBackend` has no streaming surface,
those stores are never huge) buffers the stream and delegates to the backend's
own `writeBuffer`/`readBuffer` instead; still correct, just not memory-saving
for that subtree.

**Branch-scoped mounts.** `registerMount(prefix, backend, { branchScoped: true })`
marks a mount whose backend answers per feature branch — `SpecFS`, `ProjectFS`,
`DocsFS` and the retired `/Specs/<project>` refusals (`src/lib/specs/spec-mount.ts`)
— and `registerBranchScopedNamespace("/Specs" | "/Projects")` the namespaces those
live in, mounted or not. `branchScopedPrefixes()` returns both. A caller with no
branch scope — an item's plugin through `sdk.vfs`
(`src/lib/bos-plugins/item-vfs.ts`, 057 FR-015) — is refused every path under
one, and `/Documents/Chats`; a remove or a rename's source also when it
*contains* one (`remove("/Documents")` would take Chats with it). Branch-scoped is
a property of the mount: a branch-coupled mount added later is refused by being
registered as one.

`SpecFS` (and `ProjectFS`, which composes it) resolve the feature branch's copy
of their store through `src/lib/specs/branch-route.ts` — the same router Build
Studio's spec API calls, so `/Specs` and Build Studio cannot route one write two
ways. A write needs a branch and lands on it (the Supervisor's mount, or without
one a worktree of the store on the branch); a read on a branch whose mount is
missing, or whose `begin` failed, fails naming the branch — it is never answered
with base. See [Build Studio](../build-studio.md) → "One route, two doors" for
the full rules (coupling, the Project rule, `.git`). Both doors then resolve
every path under the branch copy through the one jail (`src/os/path-jail.ts`
`jailResolveReal`: by text and by real location; `entry` for a remove and both
sides of a rename).

`await hostPath(vfsPath)` returns the validated real filesystem path backing a
VFS path (refusing escapes, by `..` or through a link, same as every other op) —
used internally where a subsystem must operate at the host level
(`run_command`'s bind mounts, memory/scheduler lock-file stats). Not exposed
over HTTP.

A path with **no folder on disk** behind it is refused by name
(`NoHostPathError`): one a mount serves (`/Specs/user-specs/…`), one a mount
lies below (`/Specs`, `/Methods`, `/`), and one in a branch-scoped namespace
(`/Projects/…`). The local directory there is at most the stub that makes the
folder list; answering it made `run_command` bind an empty folder in place of
the spec store (`tests/assistant/run-command-mounted-path.test.ts`).

---

## HTTP surface

| Route | Methods | Purpose |
|---|---|---|
| `/api/fs` | GET (`op=list\|read`), POST (`op=write\|mkdir\|delete\|rename`) | VFS operations |
| `/api/fs/raw` | GET `?path=`, PUT `?path=` | Streamed raw file bytes — GET serves (images, etc.), PUT accepts a streamed upload; neither buffers the whole file |
| `/api/fs/raw/<path>` | GET | The same streamed GET with the path in the URL instead of a query param, so a document loaded from it resolves relative references against its own folder (used by file handlers — see [App associations](../apps/associations.md)) |

Client helpers live in `src/lib/os-client.ts` (`fsClient.list/read/write/mkdir/
remove/rename/rawUrl`).

**A raw GET is always a sandboxed document.** Both shapes answer every response
(200, 206, 404, 416) with `Content-Security-Policy: sandbox allow-scripts` and
`X-Content-Type-Options: nosniff` (`src/lib/files/serve.ts`; the tokens are
`FILE_DOCUMENT_SANDBOX` in `src/os/app-sandbox.ts`, which Web View's frame reads
too). The bytes are served at BOS's own origin, and an HTML or SVG file opened by
navigation — a link in a chat, a new tab — has no frame around it: without the
header, any HTML that reached the VFS (a download, an upload, an attachment, an
agent's file) ran as BOS on one click (`tests/os/fs-raw-sandbox.test.ts`). An
`<img>`, `<video>` or wallpaper ignores a subresource's CSP, so media is
unaffected; a document opened this way runs its scripts but reaches nothing of
BOS's, and its own `fetch`es to BOS are cross-origin.

Every route runs inside the request's **feature scope**, and a request's scope is
its **conversation**: the `x-bos-conversation` header, or `?conversationId=` where
a plain navigation cannot set headers (`/api/fs/raw`, `/api/fs/download`). A
branch-scoped mount reads that conversation's active branch on the server. A
request cannot name a branch — the `x-bos-feature-branch` header and `?branch=`
parameter that once could are gone (005 FR-012), so a request without a
conversation simply has no branch.

**Why this matters beyond the Files app:** a marketplace item's `services/`
facet (background daemon, `user-specs/002-service-daemons`) runs as a plain
Node worker thread, unbundled and outside the `@/` module graph — it cannot
`import "@/os/vfs"` directly. It reaches the VFS the same way any other
external client would: a plain loopback HTTP call to `/api/fs`/`/api/fs/raw`
on `localhost` (not a browser request, so none of the same-origin/CORS
sandboxing that applies to iframe apps is relevant). Small/metadata operations
(list, stat, mkdir, delete, rename, small read/write) go through `/api/fs`;
large file transfers go through `/api/fs/raw`'s streaming GET/PUT. See the
`bos-domain` skill's `references/target-marketplace-item.md` (`seed/skills/
build-studio/`) for the full guidance a spec/plan should follow here.

---

## Consumers

- The **Files** app (`src/apps/files/index.tsx`) is a thin UI over `fsClient`.
- **Conversations** (`src/lib/agent/conversations.ts`) store chat threads at
  `/Documents/Chats/<id>.json` through `fsClient`.
- **Workflows** — the bos-core engine that stored under `/Workflows/` has
  been retired; its service-owned replacement (an item, `items/workflows/` in one of the user's marketplaces)
  uses the same `/Workflows/` location via the loopback `/api/fs` bridge.
- Sub‑agents get VFS tools (`file_list`/`file_read`/`file_write`/`file_mkdir`)
  as their **default** toolset — see
  [Sub‑agents](../assistant/sub-agents-and-delegation.md).
- The agent-facing surface is the eleven `file_*` tools, all **server** tools in
  `src/lib/assistant/tools/server/files.ts` — their contracts, the branch‑coupling
  rules, and the recipe for adding one are in
  [file tools](../file-tools/file-tools.md).

---

## Critical rule

The file tools (`file_list`/`file_read`/`file_write`) and the Files app **only see
`data/vfs`**. To change BOS, edit `src/` (via the developer agent's own tools or
the repo‑scoped dev tools), **never** through the VFS. Don't hunt for BOS code in
the VFS — it isn't there.
