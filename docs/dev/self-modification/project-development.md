# Project development

A **project** is a repository the user registered with BOS (Settings → Repositories) that BOS **drives but does not host**.

`050` made such a repository visible to BOS as a *spec store*. It deliberately stopped there, to avoid a second source of truth about which repositories exist — but the consequence was that the repository was visible **only** as its spec subdirectory, and the project around it had no representation in any execution path. `050` FR‑003a already said the ordinary development tools operate on the whole repo; `053` is what makes that true.

> **The run this exists because of.** A user registered their game repository and asked the assistant to build it. BOS created a feature branch in its **own** source repo, checked out a full BrowserOS worktree, copied the entire data directory (hardlinking failed, so it degraded to a full copy of 8.5 GB), allocated a preview port and ran `next build` twice. The sub‑agent — handed a BrowserOS checkout and a note saying "all spec stores are mounted here, they hold the authoritative specs" — had nowhere legal to put game code and wrote the whole game into the VFS, outside any repository. A third delegation existed only to relocate it, a fourth to repair what relocating it broke. The reconciler deleted the branch twice mid‑session. `git_push` could not resolve the credential BOS had itself recorded, so the agent pasted a live PAT into a tool call. None of it was caught by anything.

---

## The shape

| | `bos-core` / `builtin-app` | `marketplace-item` | **`project`** |
|---|---|---|---|
| Runs inside BOS? | yes | yes | **no** |
| Lives in | BOS source | one of the user's marketplaces (`user-marketplaces/<id>`; the branch scope names which) | **its own repository** |
| Branch | `bos/` | `bos/` | **`prj/`** |
| Finished by | build → preview → promote | build → install → promote | **commit → merge → push** |

A project is none of the first three, and before `053` an orchestrator classifying one had no correct answer available and had to improvise. The fourth shape is documented for agents in [`seed/skills/bos-domain/references/target-project.md`](../../../seed/skills/bos-domain/references/target-project.md).

---

## Why the prefix is load‑bearing

`FEATURE_BRANCH_PREFIX` is `"bos/"` and it gates `isFeatureBranch`, which gates preview restoration (`preview.mjs`), the top‑bar branch list, feature‑branch reclamation (`worktree.mjs`) and `requireFeatureBranch` on every BOS control path. **A branch named `prj/<slug>` is invisible to all four without a single exception being written.**

That is the difference between a rule and an exemption. A project branch excluded by an allow‑list is one refactor away from being eligible again; one BOS's own machinery cannot name is excluded structurally.

`requireProjectBranch` (`workspace.mjs`) is the mirror image — `prj/` prefix, the same slug rule — so neither guard can be loosened to admit the other's branches. A `prj/*` branch reaching a BrowserOS route is told it is on the wrong surface and pointed at `/__supervisor/workspace/*`.

The prefix is **derived from the branch's scope**, never passed beside it: `POST /api/assistant/feature-branches` resolves the `BranchScope` first and computes the prefix from it, so `{scope: "bos-core", prefix: "prj/"}` is not expressible.

---

## Workspace, not preview

A **preview** is a workspace that additionally carries a running candidate build of BrowserOS — its data clone, its pooled port, its build state, its process. A project has none of that, so `tools/supervisor/lib/workspace.mjs` is a separate module rather than a flag on `preview.mjs`: a function whose name promises a preview and whose first act is to decide whether to make one is the shape that produced the original defect.

```
POST /__supervisor/workspace/begin    { branch, repoId } -> { worktree }
POST /__supervisor/workspace/commit   { branch }         -> { committed, head }
POST /__supervisor/workspace/merge    { branch }         -> { merged, target, push, warnings }
POST /__supervisor/workspace/discard  { branch }         -> { ok, warnings }
```

Worktrees live at `BOS_WORKTREES/projects/<repoId>/<slug>` — repo and slug encoded separately, so `prj/x` in two different projects cannot collide. There is no data clone, no port and no build state **on the record at all**; a field that can hold a port is a field something will eventually try to serve.

### Three steps that were never BrowserOS‑specific

They only looked it, because they lived inside BrowserOS‑named functions. Each had to move:

1. **The commit.** `buildAndStart` is what runs `git add -A` + `git commit` in a worktree; the harness only *stages*. "A project needs no build" is true; "a project needs nothing the build does" is false. Implementing the first literally produced a merge that reported `{"merged": true}` with the work **gone** — the merge's first act is `worktree remove --force`. `commitWorkspace` is that step, carrying both of its failure policies.
2. **The safety commit on restart.** `reconcileWorktrees` commits a dirty BrowserOS worktree before reclaiming it at boot. A project worktree is registered in a *different* repository and is invisible to that pass, so `reconcileWorkspaces` is its twin.
3. **The worktree reuse predicate.** `isHealthyWorktree` ended on `fs.stat(<wt>/node_modules)`, and its failure path is a forced worktree removal. A project worktree is never hydrated, so inheriting it meant the **second** provision deleted the first one's uncommitted work — and `/workspace/begin` is reached on every file op. The requirement is now a parameter; the prune/teardown/add sequence stays shared, because that is the part that has been got wrong before.

---

## Merging

Project merge reuses the coupled‑repo promote's *mechanics* — working‑tree merge, plumbing merge for a checkout it must not touch, branch delete, conflict escalation — and owns its target, its push and its result, because four of `promoteCoupled`'s properties are wrong here and three fail silently:

| | |
|---|---|
| Returns `void`, outcomes in `warnings[]` | a caller cannot tell "merged" from "nothing to merge" |
| Silent return on an absent ref | answering `ok: true` for a merge of nothing |
| Merges into **whatever is checked out** | right for a repo BOS controls, wrong for one it contributes to |
| `runAutoPush` skips `autoPush: false` | which is **every** repository `050` registers |

So the merge targets the repository's own **default** branch, merges by plumbing when that branch is not checked out (so a user's working tree is never touched), and reports the push as one of three distinguishable states:

```js
push: { status: "pushed", remote }
    | { status: "none",   reason }   // there is no remote — NOT the same as "pushed"
    | { status: "failed", remote, error }
```

---

## The VFS surface

`/Projects/<id>` is rooted at the **repository**, with the project's specs as one directory inside it. That ordering is the fix: reading it backwards is what put a game outside any repository.

`/Specs/<id>` is **retired** for a project, and retired by *registering a refusing mount* rather than by removing one. `unregisterMount` does not fail closed — `findMount` returns null and the path falls through to the plain VFS, which creates a real directory under `data/vfs/` that reads back perfectly and never reaches the repository (`050` FR‑003c). Only a registered backend can refuse, so **the mount is the refusal**, and every stale reference becomes a loud error naming the right path.

`ProjectFS` **composes** `SpecFS` rather than reimplementing it (one branch gate, one commit scheduler) and rather than merely configuring it with `repoOffset: ""`. An empty offset is not neutral — it is what switches off the crash‑recovery sweep's scoping while leaving the sweep, so BOS would commit a user's unstaged edits under a chore message in a repository it merely contributes to. Two options carry the difference, and both are store policy rather than gate policy:

- `hideDotfiles: false` — at a repository root, `.gitignore` and `.github/` are source.
- `startupSweep: false` — a user's working tree is not BOS's to commit.

Branch→git‑root resolution is **injected** (`branchRoot`), because `<codeWorktree>/specs/<storeId>` is not a fact about a filesystem — it is knowledge of how the Supervisor lays out coupled mounts for a preview, which a project has none of. Both spec‑fs modules learn it, by different seams: `src/os/fs/spec-fs.ts` is an `FSBackend` class, `src/lib/dev/spec-fs.ts` is a function module — and the second is **Build Studio's read path**, so without it the first thing a user does after starting a project branch would throw on every row.

---

## Delegation

`claude-runner.ts` selects its arm from the active branch's scope:

```
contentOnly               → a scratch dir under dataDir()      (unchanged)
scope.kind === repository → /workspace/begin → project worktree
otherwise                 → supervisorBegin  → BOS worktree     (unchanged)
```

A scope that cannot be **read** fails loudly rather than defaulting to BrowserOS — that default is the observed failure.

The workspace note states what the directory actually is: a worktree of a standalone repository, that BOS's source is not reachable from it, that the whole repo is the agent's to work in, where the specs sit within it, and that the project is built and tested with its **own** toolchain. The note it replaced said "all spec stores are mounted here … they hold the authoritative, up‑to‑date specs", which is the sentence that produced the failure.

`projectNote` reports commits and branch, inherits `candidateNote`'s rule that a run which did not complete never earns confident wording, and says plainly that **BOS provides no green light**: three consecutive delegations in the observed run reported verified work on a game that died on load.

---

## Credentials

Every git operation against a project resolves credentials **from the remote's URL** through `resolveAuthForRepo`. Four tool modules each carried their own `buildAuth` calling `resolveAuth(remoteName, authType)` with no `provider` — and `resolveAuth`'s OAuth arm opens with `if (!provider) return null`, so the branch holding the credential `050` records at registration was unreachable by construction. `origin` is also not a scope: every filesystem BOS knows names its remote `origin`.

An agent must never need to supply a credential to push to a repository BOS registered.

---

## Related

- [Live version control](live-version-control.md) · [DataFS data isolation](data-isolation-datafs.md)
- [`AGENTS.md` § Registered projects](../../../AGENTS.md)
- Spec: `user-specs/build-studio/053-project-development/`
