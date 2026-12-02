# Self-modification: data isolation (DataFS)

Spec: `specs/006-data-isolation/spec.md`. User‑facing:
`docs/usage/settings/data-isolation.md`.

When a candidate BOS version is previewed, it must run against an **isolated copy**
of `data/` so testing it can't corrupt live data. Modules: `src/lib/datafs/`.

---

## Capability probe (`src/lib/datafs/probe.ts`)

Detects what the host filesystem supports and which isolation methods are viable:

- `IsolationMethod = "reflink" | "hardlink" | "copy"` plus `"auto"`.
- Reports flags like reflink (CoW) support and whether the data dir sits on
  ZFS/btrfs, used to rank methods. Exposed via **`/api/datafs`** (GET) → the
  compatible methods. The First‑Run wizard and the **Data Isolation** tab
  (`DataFsTab`, `datafs` namespace) read it and default to the best available.

The chosen method is persisted to `data/config/datafs.json` (`{ method }`).

### The probe tests the PAIR, not the data dir

Every capability is measured **from a file in the clone source to a path under
`dataClonesDir()`** (`src/os/data-dir.ts`), and the clone root that was measured
is reported back as `caps.cloneRoot`. The clone source is `dataDir()` **unless
`BOS_CLONE_SOURCE` names a same-mount view of that same directory** (`cloneSource()`
in `src/os/data-dir.ts`) — the exact override the Supervisor's clone layer reads
(`cloneSource()` in `tools/supervisor/lib/worktree.mjs`). Both sides read the same
env var, so the capability set the probe reports to Settings always matches the
method a clone will actually use: a deployment that can hardlink reports it as
selectable, and one that can't doesn't.

> Before this, the probe measured from `dataDir()` and the Supervisor cloned from
> `cloneSource()`. On the bastion's single-mount layout (`/bos/data` → `/bos/data-clones`)
> the Supervisor produced hardlink clones while the Settings tab showed Hardlink
> disabled and recommended `copy` — the two components disagreed on the source path
> and answered a different question than the one they were meant to answer together.
> See `tests/datafs/probe-clone-source.test.ts`.

The probe also reports `caps.cloneSourceDiffers` (true when `cloneSource()` is not
`dataDir()`), so the Settings tab can name the right cause when a method is greyed
out: a cross-mount clone root, not the filesystem. "Not available on zfs" about a
filesystem that hardlinks perfectly well sends the reader to check the wrong thing.

This is not a detail. `link(2)` refuses to cross a **mount**, even when both
paths are on the same filesystem, and the bastion gives each container the two
directories as two separate bind mounts:

```
bind …/<user>/data        -> /app/data
bind …/<user>/data-clones -> /data-clones
```

The probe used to create both its scratch file and its link inside `dataDir()`,
which always succeeds, so it reported `hardlink: true` on a deployment where
`cp -al` failed with `Invalid cross-device link` on every single file. The clone
layer then fell back to `cp -a` and each "free" clone silently became a full
copy of the data dir. See `tests/datafs/probe-clone-root.test.ts`.

**A capability probe has to perform the capability**, against the exact pair of
paths the operation will use.

### What the probe still cannot tell you: file ownership

The probe answers *"can this filesystem pair hardlink at all"*. It cannot answer
*"can this process hardlink **this file**"* — and with `fs.protected_hardlinks=1`
(the default on most distros) that is a real, separate question. The kernel
permits `link(2)` only when the caller **owns** the source file, or can both
**read and write** it. The probe links a file it created itself, so it owns it
and passes by construction.

The consequence is disproportionate: **one** file under `data/` owned by another
uid at mode `0644` aborts `cp -al` and downgrades that clone to a full byte copy
of the entire data dir. On production 2026‑09‑30 that was a single root‑owned
`repositories/fpsoffice/.git/index`, left behind by a `git status` run as root
through `docker exec` (git rewrites the index via lock‑and‑rename, so the new
file belongs to whoever ran it), and it cost an 8.6 GB copy.

`explainCloneFailure` in `tools/supervisor/lib/worktree.mjs` appends this
mechanism — the sysctl, the ownership rule, and the offending path — to the raw
`cp` stderr on the fallback, because the bare message names none of them. To
find offenders:

```
find <data dir> ! -uid $(id -u) -print
```

**Never write into `data/` as a different user than the Supervisor runs as** —
including one‑off `docker exec` shells, which land as root by default. Pass
`-u 1000:1000` (or whatever `BOS_UID` is) when poking at a live deployment.
See `tests/supervisor/clone-hardlink-eperm.test.mjs`.

---

## Clone (the Supervisor)

The preview clone is provisioned by the Supervisor's `provisionClone(target)`
(`tools/supervisor/lib/worktree.mjs`), which reads the `datafs` method and runs `cp`.
BOS's server provisions no clone itself (a `src/lib/datafs/clone.ts` that nothing
called was removed in spec 058):

| method | command | notes |
|---|---|---|
| `reflink` | `cp -a --reflink=auto` | block‑level CoW; falls back to copy |
| `copy` | `cp -a` | plain recursive copy (universal) |
| `auto` / `hardlink` | `cp -al` | hardlink farm (shared inodes) |

**Hardlink isolation is safe because all BOS writes are atomic**
(`writeFileAtomic` = temp + rename → a new inode, so the canonical file is never
mutated in place).

### The method is verified before it is used, and reported after

`provisionClone(target)` returns **`{ method, target, degradedFrom?, reason? }`**
— the method *actually used*, which is not always the one configured:

1. `auto` resolves by **performing one link (or one block clone) into the clone
   target's own parent directory**, cached per directory. A method that cannot
   work there is never chosen.
2. An **explicitly configured** method that the same probe rejects is logged at
   **error** level and returned as `degradedFrom`, because the substitute costs a
   full copy of the data dir *per branch*.
3. A failure *after* a successful probe still falls back to `cp -a`, but loudly,
   and the caller is told.

`_provisionPreview` carries any degradation onto the preview as `cloneWarning`,
which `/__supervisor/begin` returns alongside `baseWarning`.

`cp` is run through `runCp()`, which keeps only the head of stderr and drains the
rest. `execFile`'s 8 MB `maxBuffer` used to overflow on the one-error-per-file
flood that a cross-mount `cp -al` produces, so the rejection read
`stderr maxBuffer length exceeded` and destroyed the line that said
`Invalid cross-device link` — a diagnostic that failed under exactly the
conditions it existed to diagnose.

### The clone source: making the hardlink farm possible at all

`link(2)` refuses to cross a **mount**, even when both paths are on one
filesystem. Two directories therefore share "link-ability" only if one mount
covers both — and in the bastion the data dir and the clone root were two
separate binds of two sibling host directories, so `cp -al` failed with EXDEV
on every file and every clone was a full copy.

`BOS_CLONE_SOURCE` names the **single-mount view of the canonical data dir**:
the same directory `BOS_DATA_DIR` names, reached through a path that shares a
mount with the clone root. The bastion binds the user's own directory once at
`/bos` and sets:

```
BOS_CLONE_SOURCE=/bos/data          # same dir as /app/data, one mount with ↓
BOS_DATA_CLONES=/bos/data-clones
BOS_DATA_DIR=/app/data              # unchanged
```

`BOS_DATA_DIR` deliberately does **not** move: `installItemLink` writes
`data/system/<id>` as an ABSOLUTE symlink, so re-addressing the data dir would
break every installed item in every existing container.

Unset — the standalone layout — it is exactly `CANONICAL_DATA` and nothing
changes. It is read by **both** the Supervisor's clone layer (`cloneSource()` in
`tools/supervisor/lib/worktree.mjs`) and the base server's capability probe
(`cloneSource()` in `src/os/data-dir.ts`); both must agree on the source path so
the method set Settings offers is the set a clone will actually perform. It is
**not** a second data dir, and anything it points at must be the very same
directory.
See `tests/supervisor/clone-source-view.test.mjs` and
`tests/bastion/clone-single-mount.test.ts`.

### A directory at the clone path is not a clone

`provisionClone` returns `{ method: "existing" }` only for a clone carrying
**`.bos-clone-complete`**, written inside the staging dir as the last step
before the atomic rename.

The staging dance keeps a half-finished *copy* from ever appearing at the
target; it cannot stop something else creating that path. Production had
`/data-clones/bos/<branch>` holding just `events/`, the local marketplace and `vfs/` —
what `mountCoupled` and a running preview write — after the real clone was
deleted from under the in-memory preview record. The old existence check called
that "already provisioned", so the preview ran against a data dir with no
config, no agents and no installed items, permanently and silently.

A marker-less directory is **not** simply rebuilt — every clone predating the
marker is in that state, and rebuilding would discard a live preview's data.
It is compared against the clone source's top-level entries: carrying all of
them means complete, so it is **adopted** (marker written, content untouched);
missing entries means stub, and it is rebuilt. See
`tests/supervisor/clone-completeness.test.mjs`.

### A clone keeps its source's links pointing where they pointed

`cp -a` copies a symlink's target *text*. An absolute link therefore resolves in
the clone as in the source; a relative one only does while it stays inside the
data dir — then it points at the clone's own copy, which is the isolation the
clone exists for. A relative link that **leaves** the data dir means something
else one level deeper. A developer checkout has three:
`specs/bos-system-specs -> ../../../bos-system-specs/`,
`specs/user-specs -> ../../../user-specs/` and (before 071) `user-apps -> ../../bos-marketplace`.
In `bos-data-clones/bos/<branch>/` they pointed at nothing.

No preview reads them (a preview's specs are `<worktree>/specs`, its scoped
marketplace is the coupled mount), but `next build` walks the whole project root —
Turbopack references the root for any `fs` call with a path it cannot resolve at
build time — and an unresolvable link under it is a FATAL panic. Every preview
branch with a clone broke the production build (2026-10-29).

So `keepEscapingLinksFaithful` (`worktree.mjs`) walks the **source** for
relative links that leave it and rewrites the clone's copy to the absolute
target it had — what `cp -a` already does for an absolute link — but only while
the clone's link still holds the source's text, so a link the preview made
itself is never second-guessed. It runs on every provision, `existing` included:
a clone made before it is repaired the next time it is used. Rewriting replaces
only the clone's own directory entry; in a hardlink farm the source's link is a
separate name for the same inode and is untouched. See
`tests/supervisor/clone-escaping-links.test.mjs`.

**A mount is never a link.** `mountCoupled` used to decide "already mounted" by
looking for `.git` at the mount point — through a symlink. A clone's marketplace
that resolved to the canonical checkout, while that checkout sat on the
preview's branch, was taken for the preview's own mount, and the preview wrote
into the user's real repository. A link at the mount point is now removed (the
link, never its target) and the worktree created. See
`tests/supervisor/mount-not-through-a-link.test.mjs`.

### Install links into the user's marketplaces point into the clone

The one exception to keeping links as they were. An install link
(`system/<id>`) is absolute, so a clone's copy of one made on base points back
into **canonical** `user-marketplaces/` — and from there a preview would serve
base's unedited copy of the branch's own item, and write (an app's storage, a
plugin's files) into base's live repository for every other one.
`retargetMarketplaceItemLinks` (`worktree.mjs`) therefore rewrites every link
into canonical `user-marketplaces/` to the clone's own `user-marketplaces/`,
whichever marketplace it is — the scoped one is then the coupled mount, the
others the clone's plain copies. A registered read-only marketplace's links are
left alone: those clones are never copied per preview nor written. It uses the
071 migration's `relinkItems`, so the two cannot disagree about what "a link
into" means.

### Clones are reclaimed when their branch goes away

`reconcileDataClones()` (`tools/supervisor/lib/worktree.mjs`, run at boot right
after `reconcileWorktrees()`) removes:

- `<CLONES>/bos/<name>` when no `bos/<name>` branch (nor any `bos/<name>/…`) exists
- `*.provisioning` staging dirs, which are only ever debris from an interrupted copy

A clone can hold data the preview itself wrote, so a clone whose branch still
exists is never touched, and anything outside the `bos/<branch>` layout is left
alone. Before this existed, `discardPreview` was the *only* thing that removed a
clone — deleting an abandoned branch by hand left its clone on disk forever.

---

## How it's wired

- The Supervisor gives each version its own `BOS_DATA_DIR` (`dataDir()` reads it).
  Active = canonical `data/`; a candidate = a clone under `BOS_DATA_CLONES`.
- **Promote is code‑only:** the new active restarts on **canonical** data and the
  clone is discarded — so anything written under `data/` during a preview
  (config, memory, installed items and their consent, …) does not survive
  promote/discard, by design, **except** what is branch-coupled (the
  branch's marketplace, below) and what is rooted in canonical data in the first place (below that).

### Exception: canonical data is written for real

A few stores must survive a discarded preview, so a preview writes them in the
**canonical** data dir, not its clone. The one helper for that root is
`canonicalDataDir()` (`src/os/data-dir.ts`: `BOS_CANONICAL_DATA` under the
Supervisor, `dataDir()` without one, read per call — 057 FR-012):

| Canonical path | Written by |
|---|---|
| `vfs/Documents/Chats/` | the conversation store (`CANONICAL_SUBPATHS`, `src/os/vfs.ts`) |
| `logs/` | the logger (`src/lib/logging/paths.ts`) |
| `scheduler/` | the scheduler's container-wide election lock (`src/lib/scheduler/lock.ts`, over `src/lib/locks/file-lock.ts`) |
| `conversations/` | the cross-process conversation locks and run leases (063, `src/lib/locks/conversation-lock.ts`) |
| `app-data/<item-id>/` | an item's plugin through `sdk.data`, and the app `storage` capability as `storage.json` (057 FR-013, FR-013a) |
| `app-storage/<item-id>.json` | the app `storage` capability's legacy mirror, kept current for older versions sharing this data |

This is a deliberate deviation from the isolation above (057 plan, Complexity
Tracking): an untested plugin or app running in a preview writes the user's real
item data, so that data is not lost with the clone, as conversations already are
not.

**Sharing the files is what makes ordering them necessary.** Writers are
ordered within a process by `enqueuePerKey`, and between a base and a preview
by the cross-process lock (063): every read-modify-write in
`conversation-store.ts` and `sidecar.ts` runs inside `withConversationLock`,
taken *inside* the queue so a process contends once. A write that cannot take
the lock in time fails naming the holder — it does not wait forever, and it
does not proceed anyway.

One thing the lock cannot do: a read and a write that are two separate CALLS
are not one critical section. The agent loop is exactly that — it loads the
transcript when a run starts and saves its whole in-memory array at every step
— so a rating written in between is erased by its next save whoever holds what.
That case is answered by the **run lease**: a run claims the conversation for
its lifetime, and the other process sees it and refuses rather than accepting a
write it is about to lose. The rows above that are NOT conversations
(`logs/`, `app-data/`, `app-storage/`) are append-only or last-writer-wins by
nature and take no lock.

The consent file (`system/.method-pack-opt-ins.json`) and its grandfather marker
(`system/.plugin-opt-ins-grandfathered`) are **not** canonical: they sit beside the
install links in per-process data, so a consent given in a preview goes with that
preview's install and is discarded with it.

### Exception: the branch's marketplace is branch-coupled, not cloned

Each of the user's marketplaces, `dataDir()/user-marketplaces/<id>` (a real git
repo, `src/lib/gitfs/store.ts`), used to be just part of the blanket clone like
everything else here — a disconnected, un-branched snapshot. That silently
destroyed marketplace apps installed during a preview: they lived only in the
clone, which is discarded on promote regardless of whether the code merge
itself succeeded. Now the marketplace a branch's **scope** names — and only that
one — is mounted the same way a spec store is (020-branch-coupled-specs): a git
worktree of the canonical repo, checked out on the *same* `bos/<feature>` branch
as the code, placed at `<dataDir>/user-marketplaces/<id>` inside the clone (not
inside the code worktree — unlike specs there's no root override to redirect it,
so mounting it exactly where `dataDir()/user-marketplaces/<id>` already resolves
needs no changes anywhere in `src/`). Which repositories a branch couples:

| Branch scope | Coupled in the clone | Every other marketplace |
|---|---|---|
| `marketplace-item` (`marketplaceId: m`) | `user-marketplaces/m` | the clone's plain copy |
| `bos-core`, `repository`, none | none | the clone's plain copy |

Promote merges the coupled marketplace right after the spec stores and before the
clone is discarded; discard drops the worktree + branch. Edits to the plain copies
are discarded with the clone like any other clone data. See "Which repositories a
branch couples" and "The branch's marketplace is branch-coupled too" in
[live version control](./live-version-control.md) for the full mechanics,
including the one wrinkle unique to a marketplace (its primary checkout isn't
always on its default branch, unlike a spec store).

## Atomic writes are the contract

`src/os/atomic-write.ts` `writeFileAtomic()` (temp + rename) is what makes the
hardlink farm safe and keeps stores crash‑consistent. **Every store that persists
under `data/` must write atomically.** (Memory uses its own temp+rename; skills,
agents, config, settings use `writeFileAtomic`.)

> **Spec gap:** `datafs.md` envisions a *single* DataFS funnel (`root()`,
> `writeAtomic`, …) and **five** backends (incl. ZFS/btrfs snapshots and a sparse
> overlay). Today there is **no unified funnel** (stores use `dataDir()` + atomic
> write directly) and only **reflink/hardlink/copy** are implemented (snapshot/
> overlay are not). See the Data Isolation owner spec.
