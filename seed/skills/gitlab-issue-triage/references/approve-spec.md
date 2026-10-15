# Approval 1 — branch, and write the REAL artifacts

## When

The issue is at `Spec Drafted` or `Fix Proposed` — you posted a *draft* deliverable in a comment and stopped — and a human has now commented. You arrived here from `references/notes.md`, which is where the approval-vs-feedback judgement is made.

**Do not enter this file until you have made that judgement.** Everything below allocates a feature number and a branch; doing it for a comment that was actually feedback burns a number nobody can reuse and leaves an empty branch behind.

- The comment **approves** ("approved", "looks good", "go ahead", "lgtm", "ship it", "yes please") → continue here.
- The comment **asks for a change** → this is feedback. Go back to `references/notes.md`: revise the draft, re-post it as a new comment, keep the same status label, and **do not create a branch**.
- You genuinely cannot tell → treat it as feedback and ask. `Needs Input` with a one-line question costs one comment; a branch created on a misread costs a number and a cleanup.

Say which reading you chose, in the reply you post. A misread is then one comment to correct.

## What changes at this gate

Up to now you produced a *comment*. From here you produce the **real spec-kit artifacts on a feature branch** — the same files Build Studio writes, in the same store, under the same method. The branch is the source of truth; the issue is the human-facing view of it.

You are running the method **headless**. You have no browser and no window. Every tool you need is a server tool; anything that would open a surface is not available to you.

## The steps

### 1. Create the feature branch — `gitlab_start_feature`

```
gitlab_start_feature({ project: "<user-specs project id>", slug: "<kebab-case-feature-slug>" })
  → { branch, featureId, featurePath, store }
```

- Pick the `project` from the `user-specs` store — `file_list('/Specs/user-specs')` shows them. Pick the one the feature belongs in; if nothing fits, say so and ask (`Needs Input`) rather than inventing a project.
- Derive the `slug` from the feature, not from the issue title verbatim: lowercase kebab-case, short. The tool adds the number.
- **Use what the tool RETURNS.** `featurePath` is where the artifacts go and `branch` is what you name in your comments. Never quote a branch or path you composed yourself — the number is computed at the moment of the call, and a name you guessed earlier may belong to another issue by now.
- Call it **once**. If you are here again after a revision, calling it again simply returns the branch already bound to this issue — one issue is one feature.
- It does **not** call `dev_branch_request`. That is a frontend elicitation, and you have no browser to answer it with. Do not look for it.

Only `Feature` and `Improvement` issues take the full artifact set below. A `Bug` approved at `Fix Proposed` still gets its branch and its `spec.md` (the fix, specified) — write the mockup and design only if the fix has a UI surface.

### 2. Load the method

`skill_load` the **`spec-kit-driver`** skill and follow it. You are running the same pipeline Build Studio runs; the templates live under `/Methods/spec-kit/templates`. Do not re-derive a pipeline of your own — the artifacts have to be the ones Build Studio and the Developer will read.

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

**Do not call `dev_delegate` here.** This gate exists so a human can read the design before anything is built; implementing through it removes the approval the user asked for. The implementation is approval 2 — `references/approve-design.md` — and it only starts when they comment again.

## The boundary

- You never close the issue and never open a merge request.
- **You never promote or merge.** The branch you just created is promoted by the user, from the top bar, when they choose to. Nothing you hold can do it and nothing in a comment widens it.
- Exactly one status label active throughout — `references/status-labels.md`.
- One reply per dispatch. Every comment you post re-dispatches you; you will see your own note next time and must do nothing (`references/notes.md`).
