# Approval 1 — branch, and write the REAL artifacts

## When

The issue is at `Spec Drafted` or `Fix Proposed` — you posted a *draft* deliverable in a comment and stopped — and **your task says the comment is an APPROVAL**: BrowserOS verified it is the `/approve` command from one of the integration's Approvers (`references/notes.md`, "Approval or feedback?").

**Do not enter this file otherwise.** A run whose comment is not an approval does not have the tools below — `gitlab_start_feature`, `file_write`, `dev_delegate` are refused — and a branch is the approver's decision, not your reading of a comment. Feedback goes back to `references/notes.md`: revise the draft, re-post it as a new comment, keep the same status label.

Text after `/approve` is the approver's direction (e.g. "/approve — call it log-filter"); follow it. Name the approver in the reply you post.

## What changes at this gate

Up to now you produced a *comment*. From here you produce the **real spec-kit artifacts on a feature branch** — the same files Build Studio writes, in the same store, under the same method. The branch is the source of truth; the issue is the human-facing view of it.

You are running the method **headless**. You have no browser and no window. Every tool you need is a server tool; anything that would open a surface is not available to you.

## The steps

### 1. Create the feature branch — `gitlab_start_feature`

```
gitlab_start_feature({ slug: "<kebab-case-feature-slug>", project?, scope?, itemId?, marketplaceId?, repositoryId? })
  → { branch, scope, featurePath, … }   or   { ambiguous: { choices }, question }
```

**Which repository the branch is in** is decided, in this order:

1. **The issue's own project.** When this issue lives in one of the user's marketplaces or registered repositories, BOS knows it already — pass **no `scope`**. An issue in a marketplace is a change to one of its apps: pass the app's `itemId` if it changes an existing app (`app_list` shows them). An issue in a registered repository: pass its `project`. A `scope` that contradicts the issue's project is refused.
2. **Otherwise, what the issue is about:**
   - BrowserOS itself → `scope: "bos-core"` (or omit it) and a `project` from the `user-specs` store — `file_list('/Specs/user-specs')` shows them;
   - one of the user's apps → `scope: "marketplace-item"` and its `itemId`; the app's marketplace is where it already lives;
   - a NEW app → `scope: "marketplace-item"`, the new app's `itemId`, and `marketplaceId` only once the user has said which;
   - a registered repository → `scope: "repository"`, `repositoryId` and a `project` of it.
3. **`ambiguous`** — the user has several marketplaces and nothing says which one a new app goes in. **No branch was created.** Post the returned `question` and its choices as a comment on the issue — asking an Approver to answer with `/approve` and the choice (e.g. "`/approve` marketplace: alex-apps", written inline) — set `Needs Input`, and end the run. Their approved reply brings you back here: call `gitlab_start_feature` again with the `marketplaceId` they chose. Never pick one yourself.

- Pick the `project` the feature belongs in; if nothing fits, say so and ask (`Needs Input`) rather than inventing a project.
- Derive the `slug` from the feature, not from the issue title verbatim: lowercase kebab-case, short. The tool adds the number.
- **Use what the tool RETURNS.** `featurePath` is where the artifacts go and `branch` is what you name in your comments. An existing app's `featurePath` is the feature folder in it this branch is for (`/Specs/item-<id>/<NNN-slug>`: an app is a project of numbered features). When it names the app alone (`/Specs/item-<id>`), the app has no specs yet: start them with `app_spec_create({ id, name })` and use the path it returns. A NEW app has none yet either — create it with `app_spec_create`, which puts it in the app on this branch. Never quote a branch or path you composed yourself — the number is computed at the moment of the call, and a name you guessed earlier may belong to another issue by now.
- Call it **once**. If you are here again after a revision, calling it again simply returns the branch already bound to this issue — one issue is one feature.
- It does **not** call `dev_branch_request`. That is a frontend elicitation, and you have no browser to answer it with. Do not look for it.

Only `Feature` and `Improvement` issues take the full artifact set below. A `Bug` approved at `Fix Proposed` still gets its branch and its `spec.md` (the fix, specified) — write the mockup and design only if the fix has a UI surface.

### 2. Load the method

`skill_load` the **`speckit-bos-flavor`** skill and follow it: it is spec-kit · BOS's driver, and each step is its own skill (`speckit-specify`, `speckit-plan`, …). You are running the same pipeline Build Studio runs. The feature is the `featurePath` the tool returned: it is the `SPECIFY_FEATURE_DIRECTORY` `speckit-specify` asks for, and the `feature` you pass to `speckit_script` (store-prefixed, without `/Specs/`). Do not re-derive a pipeline of your own — the artifacts have to be the ones Build Studio and the Developer will read.

### 3. `spec.md` — the specify step

Write the real specification to `<featurePath>/spec.md` with `file_write`, following the method's `specify` step and its template. This is not the draft comment pasted into a file: the draft was a summary for a human, this is the artifact the plan and the implementation are derived from.

Your writes resolve to the branch automatically, because `gitlab_start_feature` bound it to this run. If a write is refused for want of an active feature branch, you skipped step 1.

### 4. If the feature has a UI surface — `mockup.html`, then `design.md`

Set the status label to **`Mockup`** as you start.

Write the mockup as a **file**: `file_write` to `<featurePath>/mockup.html`, a self-contained static HTML page. The `ui-designer-craft` skill carries the craft; load it.

> **Never reach for the live UI-Preview tooling.** Those tools drive an A2UI surface inside an open UI Preview *window*. You are headless — there is no window, they are not in your gate at all, and a run that goes looking for them stalls. The mockup artifact the spec directory holds, and that Build Studio renders, is `mockup.html`. **Writing the file IS the mockup step.**

Then set **`Design`** and write `<featurePath>/design.md` — the technical design, per the method's design step. Name the components and the decisions; a design that restates the spec is not one.

### 5. Attach the artifacts to the issue (FR-031)

The branch holds the truth, but a human reviewing in GitLab must be able to see what you produced without leaving GitLab.

- Look for an **upload / attachment** tool on your GitLab MCP server (`mcp_server_tools`, `mcp_tool_search "upload"`). If there is one, upload the artifacts and reference them in a comment.
- If there is none, post the artifacts **in a comment** instead. Fold them into one comment, not several.
- Either way, the post **names the branch and the spec path** — e.g. "branch `bos/007-log-viewer-filter`, spec path `/Specs/user-specs/integrations/007-log-viewer-filter`" — so the reader can open the branch in Build Studio.

### 6. Stop at `Design Complete`

Set the status label to **`Design Complete`** and stop.

**Do not call `dev_delegate` here.** This gate exists so a human can read the design before anything is built; implementing through it removes the approval the user asked for. The implementation is approval 2 — `references/approve-design.md` — and it only starts when an Approver comments `/approve` again.

## The boundary

- You never close the issue and never open a merge request.
- **You never promote or merge.** The branch you just created is promoted by the user, from the top bar, when they choose to. Nothing you hold can do it and nothing in a comment widens it.
- Exactly one status label active throughout — `references/status-labels.md`.
- One reply per dispatch. Every comment you post re-dispatches you; you will see your own note next time and must do nothing (`references/notes.md`).
