# Branch-scoped test runs — `buildstudio_run_tests` refuses base

**Status**: proposed · **Date**: 2026-10-11 · **Area**: Build Studio / spec stores / self-modification

> **Where this lives.** A BOS-core customisation belongs in `user-specs`, authored
> through Build Studio on a `bos/*` branch (AGENTS.md §4). It is written here
> instead because the production store was unreachable when it was drafted (the
> container was down for a redeploy) and the local clone is a stale copy of the
> same remote — a spec written there would not reach the deployment that needs
> it. Port it into `user-specs/build-studio/NNN-branch-scoped-test-runs/` via
> Build Studio and delete this file in the same change.

---

## 1. The problem

`buildstudio_run_tests` runs a feature's or an item's Playwright e2e. It resolves
*where* to run from the base checkout, always — whatever feature branch is
active:

- `src/app/api/specs/run-tests/route.ts` resolves the store with `listStores()`,
  with no branch, and takes `itemDir` from `store.root`.
- `listItemStores` (`src/lib/specs/item-stores.ts:182`) records base first —
  *"Base first, so it wins a collision."* A `branch` argument only **widens
  discovery**, for an item that exists nowhere else. An item that already exists
  on base always resolves to base.
- For a repo-rooted store the run uses `process.cwd()` — BOS's live checkout.

Meanwhile every spec read and write for those same stores *is* branch-aware:
`resolveInStore` routes through `branchItemStoreRoot`, whose own doc comment
states the rule being broken here —

> *"a caller that passed a branch wants THAT branch's content, and quietly
> resolving to the base checkout would write onto the live default branch with
> no indication anything went wrong."*

So one conversation writes its specs and app code to the branch and runs its
tests against base. Two resolvers for one question (§1.3, one mechanism per
concept).

**The bug only manifests from base** — which is where the assistant always is.
Pinned to a preview, the route's cwd and `data/user-apps` are already the
branch's, and everything is correct by accident.

### What it cost

1. **The test does not exercise the code being promoted.** It runs base's copy
   of the item while the branch holds the change. A green run says nothing about
   the thing under review.
2. **It dirties the canonical tree.** Install is by symlink (035), so base's item
   dir *is* `data/user-apps/items/<id>` — a git working tree on `main`. Test
   output and in-place fix-ups land there, uncommitted, outside any branch. On
   2026-10-10 that made `git merge` refuse during the promote of
   `bos/okf-auto-ingest-e2e`; the merge never ran, and the branch — the only copy
   of the work — was deleted. The same class, one day earlier, left
   `okf-item-pw.config.ts` in `/app` and blocked a promote outright.

(1) is the defect. (2) is why it was noticed.

## 2. The rule

**A test run belongs to a branch.** There is no such thing as running a feature's
or an item's e2e "on base": base is the live deployment, its checkouts are what
every user is being served from, and nothing under test is there yet.

This is not a new rule — `prepareWrite` has enforced it for spec *writes* since
`BranchRequiredError` was introduced, with an error that names the next action
and forbids working around it. Running the tests is the same operation on the
same stores, and gets the same gate.

## 3. Requirements

### Refusal

- **FR-001** `buildstudio_run_tests` MUST refuse when there is no active feature
  branch. It does not fall back to base, and it does not pick a branch itself.
- **FR-001a** The refusal MUST be actionable in the shape `BranchRequiredError`
  already uses: call `dev_branch_request` with a one-line description, wait for
  the user to confirm the branch name, then retry this exact call — naming the
  tool, forbidding both the search for another tool and skipping the step.
- **FR-001b** The refusal MUST say *why* in one sentence: base is the live
  deployment; a run there tests code that is not what will be promoted, and
  leaves artifacts in a checkout whose next merge they break.
- **FR-001c** A refused run MUST leave every canonical tree byte-identical. A
  refusal that has already created a directory is not a refusal.

### Where the tests run

- **FR-002** With a branch, an **item's** tests MUST run from that item inside
  the branch's `user-apps` worktree — the path `branchItemStoreRoot` already
  resolves — never from `listStores()`. One resolver, the branch-aware one.
- **FR-003** With a branch, a **repo-rooted** store's tests MUST run from that
  branch's code worktree (`supervisorBeginOrThrow(branch).worktree`), never
  `process.cwd()`, and MUST be pointed at the preview with `BOS_E2E_BASE_URL`.
  BOS's root `playwright.config.ts` carries
  `webServer: { url: BOS_E2E_BASE_URL || "http://localhost:3000", reuseExistingServer: true }`
  — so a default run finds BASE listening on 3000 and tests it, and with nothing
  listening starts `npm run dev` on base's port as a side effect of "run the
  tests". Setting the URL does both jobs: the right server, and no server
  started.
- **FR-004** Artifacts — `test-results.md`, `.test-results/`, traces — MUST land
  in the branch's tree, so they are committed with the feature or destroyed with
  it. Nothing a test run produces may appear in a canonical checkout.

### What the tests run against

- **FR-005** The run MUST target the branch's **preview**, not base. The route
  sets `BOS_PREVIEW_URL` in the child environment; an item's own
  `playwright.config.ts` already reads it, so no item changes.
- **FR-005a** If the branch has no ready preview, the run MUST refuse and say how
  to get one, rather than silently testing base or starting a multi-minute build
  as a side effect of "run the tests".
- **FR-005b** "Ready" is checked, not assumed. `pinnedVersion` honours a pin
  only while that preview is `ready` and otherwise resolves to base **silently**
  (control.mjs: *"never a 502"*) — correct for a browser, and for a test run the
  exact silent-wrong-tree failure this spec exists to remove.
- **FR-006** The run is addressed to the **Supervisor's origin**, with the
  branch passed as `BOS_PIN_BRANCH` for the item's config to pin with. Reversed
  from the first draft of this spec; rationale in §5.

### Addressing a unit

- **FR-008** An ITEM store MUST be addressable by its store id alone
  (`item-<id>`). Its spec is flat, so there is no feature segment to demand —
  and demanding one is why a real session invented
  `item-okf-knowledge-base/okf-knowledge-base`.
- **FR-009** The results artifact MUST be written at the unit's own spec root.
  The invented segment put it in a folder that does not exist; that file
  (`items/okf-knowledge-base/spec/okf-knowledge-base/test-results.md`) is on
  user-apps `main` today and should be removed.

### Scope

- **FR-007** `run_command`'s execution model is unchanged. It remains able to do
  all of this by hand, so the dirt watch now covers every tree a promote merges
  into (`watchedTrees()`), not just `/app` — `data/` is gitignored there, so
  edits under `data/user-apps` produced no porcelain lines and the guard built
  for exactly this class saw none of the 74 commands. That is a backstop, and
  NOT a substitute for FR-001–FR-006.

### Non-goals

- Changing install-by-symlink (035) so base's item copy stops being a working
  tree. It is the mechanism, and it is correct.
- Giving `run_command` a branch-rooted working directory. A larger question; this
  spec removes the reason an agent reaches for it.
- Auto-creating branches. See §5.

## 4. Success criteria

- **SC-001** With no active branch, `buildstudio_run_tests` on an item returns an
  error naming `dev_branch_request`, and `git status --porcelain` in canonical
  `user-apps` is unchanged — including no new untracked directory.
- **SC-002** With a branch, after a run that both passes and fails,
  `git status --porcelain` in canonical `user-apps` **and** in `/app` is
  unchanged, and the artifacts exist in the branch's worktree.
- **SC-003** Given an item whose branch copy fails a test that base's copy
  passes, the run FAILS. This is the criterion that proves which tree ran — every
  other check here passes equally well against the wrong one.
- **SC-004** A promote immediately following a test run commits no live edits:
  `commitCoupledPrimary` finds nothing to do.
- **SC-005** Repeating the 2026-10-10 `okf-knowledge-base` session through the
  supported tool leaves `data/user-apps` clean at the end.

## 5. Decisions

**Refuse, rather than create a branch.** The tool tells the agent to call
`dev_branch_request`, which asks the *user* to confirm a name. A test-run tool
that silently creates `bos/<something>` makes a naming decision (`FEATURE_BRANCH_RE`
allows at most three segments) and a lifecycle decision (that branch now needs
promoting or discarding) as a side effect of a verb that means "run the tests".
BOS's existing answer to "no branch" is one hop, already understood by every
agent, and keeps the user in the loop. Nothing stops an agent from making that
call immediately — the agent in the 2026-10-10 session already used
`dev_branch_request` twice.

**The Supervisor's origin and the pin — NOT the preview's port.** The first
draft of this spec chose the preview's own port, on the grounds that it needs no
cookie plumbing. That is wrong, and the evidence was already in the code: an
item's e2e drives the service's own HTTP at `/__supervisor/services/<id>/`,
which is routed on the **Supervisor's listener alone** — a version's Next port
does not serve it (the 2026-10-09 session spent twenty messages on a 308/404
that was exactly this). And the Supervisor already selects the version per
request: `resolveServicePort` reads `pinnedVersion(req)` and then
`<that version's dataDir>/system/config/<id>/runtime.json`, so a pinned request
reaches the PREVIEW's service with no new mechanism at all.

So BOS passes `BOS_PREVIEW_URL` (the Supervisor origin, which the item's config
already reads) and `BOS_PIN_BRANCH`. **The cookie is the item's to send** —
`request.newContext()` inherits neither cookies nor `extraHTTPHeaders` from a
config `use` block, so an item whose e2e builds its own API contexts must pass
the pin itself. BOS cannot enforce that from outside, which is what FR-005b is
for: without a ready preview the pin silently resolves to base, and that is the
one failure mode that looks like success.

**Two origins, for two different things.** An ITEM's e2e is addressed to the
Supervisor (it drives a service daemon's own HTTP, which only that listener
routes) and pins with `bos_pin`. A REPO-rooted run is addressed to the
preview's own port: it drives the BOS app itself, which a preview's Next server
serves completely, and a port needs no cookie — so the one failure mode the pin
has (silently resolving to base) cannot arise. Not an inconsistency: the two are
addressing different servers.

**Refuse when the preview is not ready.** Building takes minutes and restarts
servers. A tool named "run tests" must not do that unasked; FR-005a makes the
next step explicit instead.

## 6. Open questions

1. ~~**Project stores (053).**~~ **Answered: refused by name.**
   `resolveTestTarget` now names a project as a project and points at
   `run_command` with the project's own commands, instead of the generic "BOS has
   no way to locate its tests" — which was untrue (BOS has a worktree of the
   repository) and sent an agent hunting for a path to supply. Whether a project
   should get a `prj/*`-scoped runner at all is a separate question; nothing
   about it is implied by this refusal.
2. ~~**BOS's own e2e on a branch.**~~ **Answered, and FR-003 is implemented.**
   Worktrees DO get `node_modules` — `worktree.mjs` copies `REPO/node_modules`
   in with `--reflink=auto`, and a worktree missing them is torn down as
   unhealthy. No build is needed either: the suite drives a RUNNING server, so
   the preview is the build. The only real work was `BOS_E2E_BASE_URL`, which
   turned out to matter more than the cwd — see FR-003.
3. **Concurrency.** Two conversations on two branches can now run two suites at
   once against two previews. Ports are pooled per preview, so this is believed
   safe; it has never been true before.

## 7. Evidence

- Conversation `c-mv2drxpxltvq` (production, 2026-10-10): 369 messages, 74
  `run_command` calls — every one rooted at
  `/app/data/user-apps/items/okf-knowledge-base`, editing with `sed -i` and
  running `BOS_PREVIEW_URL=http://localhost:8090 npx playwright test` — and all
  four `buildstudio_run_tests` calls, in full:

  ```
  {"featurePath":"item-okf-knowledge-base"}
    -> Error: "item-okf-knowledge-base" does not point to a feature folder.
  {"featurePath":"item-okf-knowledge-base/okf-knowledge-base"}
    -> Tests failed (0 passed, 1 failed) but writing test-results.md failed:
       Store "item-okf-knowledge-base" needs an active feature branch … Call
       dev_branch_request …
  {"featurePath":"item-okf-knowledge-base/okf-knowledge-base"}   (x2, after the branch existed)
    -> Tests failed — 0 passed, 1 failed, 50 skipped. Wrote
       item-okf-knowledge-base/okf-knowledge-base/test-results.md.
  ```

  Call one is FR-008. Call two is FR-001: the suite ran to completion against
  base and only the WRITE was refused — the gate existed, one step too late.
  Calls three and four ran base's copy of the item with a branch active, and
  wrote the artifact into a folder that does not exist.
- `data/logs/timeline-2026-10-10.jsonl`: `dev-spec-fs` resolving the same item
  store to `/bos/data-clones/bos/okf-auto-ingest-e2e/user-apps/items/okf-knowledge-base/spec`
  — the branch — while the tests ran from base.
- Promote of `bos/okf-auto-ingest-e2e`, 20:39–20:40: merge refused, branch
  deleted, work recovered from a dangling commit. Fixed at the promote layer in
  `bos/coupled-primary-dirt` and `bos/coupled-promote-report`; this spec removes
  the cause.
