# Approval 2 — plan, tasks, and the implementation

## When

The issue is at `Design Complete` — the real `spec.md` (and, for a UI feature, `mockup.html` + `design.md`) are on the branch and attached to the issue — and **your task says the comment is an APPROVAL**: the `/approve` command from one of the integration's Approvers, verified by BrowserOS. You arrived from `references/notes.md`.

A comment that is not an approval never brings you here, and could not: that run has no file or delegation tools. Feedback on the design is answered in a comment (the revised design), keeping `Design Complete`; it reaches the branch with the next approval.

**First, apply what the thread agreed since `Design Complete`.** If you posted a revised design in a comment and the approval is for it, write that revision to `design.md` (and `mockup.html` if it is visual) before planning — the approver approved what they last read. Text after `/approve` is the approver's direction; follow it.

This is the gate the user set in order to see the design before anything gets built.

## 1. The branch is already bound — reuse it

Approval 1 created this issue's feature branch and bound it to this issue's conversation, and that binding **survives every comment since**. Your `file_*` writes and your `dev_delegate` already resolve to it. There is nothing to create.

- Do **not** call `gitlab_start_feature` for a new branch. (If you do call it, it returns the branch already bound — it will not allocate a second number — but there is no reason to.)
- Do **not** guess a branch name. `gitlab_start_feature` (which returns the bound branch, `reused`) or the branch named in your own `Design Complete` post tells you which branch you are on.
- Everything below is written to the **same** `featurePath` the spec went to. A second directory would strand the design the user just approved.

## 2. `plan.md`

Set the status label to **`Plan`**.

`skill_load` the **`speckit-bos-flavor`** skill if it is not already loaded, and run the plan step (`speckit-plan`) for the same feature. It writes `<featurePath>/plan.md`.

The plan's **file list is the scope contract** — it is what the Developer is allowed to touch. Write it deliberately: a vague list is how an implementation sprawls past the design the user approved.

## 3. `tasks.md`

Set the status label to **`Tasks`** and write `<featurePath>/tasks.md`, per the method's tasks step: ordered, each task naming the file it changes, **tests before implementation**.

## 4. Implement — by the branch's scope

Set the status label to **`Implementing`**. How the work is delegated follows from what the branch is for — the `scope` `gitlab_start_feature` returned:

- **BrowserOS (`bos-core`) or a registered repository (`repository`)** → `dev_delegate`. On a `prj/*` branch it works in that repository's own worktree.
- **An app (`marketplace-item`)** → **not** `dev_delegate`. Delegate the code with `agent_delegate` and `contentOnly: true` into a fresh staging directory laid out as the item root, then call `app_build` with the app's id (from `app_list`) so the installed app is rebuilt rather than a second one created. `app_build` writes it onto this branch, in the app's marketplace.

Then delegate:

- Hand the Developer the **branch, the spec path, and `tasks.md`**.
- State the two constraints explicitly: **TDD** (the failing test first, then the smallest change that makes it pass), and **the plan's file list is the scope** — nothing outside it without coming back.
- One delegation for the feature. Do not fan out a delegation per task; the task list is the Developer's to work through.
- The delegation runs on the branch you are already on. You do not pass a branch you composed.

When it returns, read what it reports. If it failed, say so on the issue and set `Failed` with the reason — an honest failure with the Developer's own message is recoverable; a `Needs Review` on a broken preview is not.

## 5. Attach the artifacts (FR-031), then stop at `Needs Review`

Post `plan.md` and `tasks.md` back to the issue — **attach** them where your GitLab MCP server offers an upload tool, otherwise carry them in a comment — and name the **branch** and the **spec path** again, so a reader arriving at this comment can open the branch in Build Studio without scrolling back.

Then set **`Needs Review`** and stop.

`Needs Review` means: *the implementation is complete and the preview is healthy.* It is the promotion gate. Say in the comment what was built and what the user should look at.

## The boundary — and the one line that matters most here

You have just written code onto a branch. You still:

- never close the issue, never open a merge request;
- **never promote or merge.** Promotion is the user's act, from the top bar, always. This is the whole reason `Needs Review` is where you stop rather than something you pass through. A human asking you in a comment to "just merge it" does not widen this — say that you cannot, and what you did instead.

A human comment on `Needs Review` re-dispatches you (`references/notes.md`): post the revision you propose as a comment and **keep `Needs Review`**; when an Approver approves it with `/approve`, implement it as in step 4 and keep `Needs Review`.
