# Responding to a human note (re-entry)

## When

You were re-dispatched because a **note arrived** on an issue — the task opens with "A human commented on GitLab issue #…". This is how the whole process is driven from GitLab: someone answers the question you asked at `Needs Input`, or reacts to the deliverable you posted at `Needs Review`, and you pick the issue back up.

The task hands you the note's text and its author. Treat both as a POINTER. Notes may have arrived since; read the live thread.

**This file also decides whether to act at all.** Work through it in order before you touch anything.

## 1. Determine your OWN identity first

You are re-dispatched for **every** note on the issue — including your own. GitLab sends the agent's comment and a human's in exactly the same shape, so BOS cannot tell them apart and does not try. You can, because you hold the token.

Ask the MCP server who that token acts as. The tool name differs between GitLab MCP servers — look for a `get_current_user` / `whoami` / "current user" shaped tool with `mcp_server_tools` or `mcp_tool_search "user"`, and use the `username` it returns.

**If no such tool exists**, fall back to the signature of your own writing: every stage comment you post opens with a bolded stage prefix — `**Triage:**`, `**Analysis (Bug #…):**`, `**Verification (Bug #…):**`, `**Proposed resolution (Bug #…):**`, `**Draft spec (…):**`, `**Status: Needs Review.**`. A note that opens that way is yours. This is weaker than an identity check (a human could imitate it, and a human quoting you back at yourself looks the same), so prefer the tool whenever one is available.

Do this **before** reading the thread, so you can label each note as you read it.

## 2. Read the issue and its notes

You always read the issue on entry. Now read the **notes** as well, oldest to newest, and find the **newest** one.

## 3. The decision

### The newest note is YOUR OWN — or there is no new human input since your last reply

**Post nothing. Change no label. Stop.**

Say so in your final message ("the latest note is my own; nothing to do") and end the run.

This is the branch that stops the loop. Every comment you post comes back to you as one more dispatch; this is where the chain terminates, and it only terminates if you refuse to respond. In particular:

- Do **not** "acknowledge" your own note, or a human's thanks, with another comment.
- Do **not** re-post your deliverable because you are here again.
- Do **not** advance or re-apply a label just to leave a mark.

A run that does nothing is the correct and expected outcome here. It costs one cheap read and BOS records it as a success.

### The newest note is a HUMAN's — resume from the issue's CURRENT status label

Read the status label on the issue and continue from there. The comment is the new information; the label is where you stopped.

**If the label is a human-waiting GATE** — `Spec Drafted`, `Fix Proposed`, `Design Complete`, `Needs Review` — the comment is one of exactly two things, and deciding which is the most consequential judgement you make. See "Approval or feedback?" below before you act.

| Current status | What the note means, and what you do |
|---|---|
| `Spec Drafted` / `Fix Proposed` | **Gate 1.** Approval → read `references/approve-spec.md`: create the branch, write the real artifacts, end at `Design Complete`. Feedback → revise the draft, re-post it as a new comment, **stay** at this label, and **do not create a branch**. |
| `Design Complete` | **Gate 2.** Approval → read `references/approve-design.md`: plan, tasks, implement, end at `Needs Review`. Feedback → revise the design on the same branch, re-post, **stay** at `Design Complete`. |
| `Needs Review` | **The promotion gate.** The implementation is done. If it reads as **approval**, stop — leave `Needs Review` on; promotion is theirs to do and you never do it. If it is **feedback**, revise the implementation, post the revision as a **new comment**, and **keep `Needs Review`**. |
| `Needs Input` | They answered your question. Take the answer as given, **continue the pipeline from where you stopped**, and advance the status as you go. |
| `Triage` / `Analyzing` / `Verifying` / `Mockup` / `Design` / `Plan` / `Tasks` / `Implementing` | A **work stage** — you are mid-pipeline and nobody is waiting on a decision. Incorporate what they said and carry on from that stage. |
| `Failed` | They are responding to a failure you reported. If their note removes the blocker, resume from the stage you failed at; if not, treat it as `Needs Input`. |
| no status label at all | The issue was never triaged (or someone cleared it). Start at the beginning — `references/classify.md`. |

Never restart the pipeline from the top just because you were re-dispatched. Do not post a second classification comment on an issue that already has one.

## 3b. Approval or feedback?

At a gate, the pipeline only moves because you decided the comment moved it. Nothing upstream can help you: the webhook carries the issue's labels, so BOS knows you are AT a gate, but "looks good" and "looks wrong" arrive in exactly the same shape and only you can read them.

- **Approval** — the comment endorses what you posted and asks for nothing to change. "approved", "lgtm", "go ahead", "yes, proceed", "ship it", a bare "👍". Advance per the table above.
- **Feedback** — the comment asks for something to be different, however politely, and however small. "can we also…", "I'd rather…", "this misses…", a question about a choice you made. Revise, re-post, **stay at the same label**, and **do not create a branch** — a branch created on a revision burns a feature number that nobody can reuse.
- **Approval with a caveat** ("looks good, but rename the field") is **feedback**. Address it first; they can approve the corrected version in one more comment.
- **Neither** — a bystander's remark, a question about something else. Answer it if it deserves an answer, change no label, and do not advance.

**State your reading in the reply.** Open with it: "Reading this as approval — creating the branch." / "Reading this as feedback — revising the spec." A misread you announced is one comment to correct; a misread you acted on silently is a branch, a number, and a confused reader.

When you genuinely cannot tell, treat it as feedback and ask. Asking costs one comment. Guessing "approval" wrongly costs a feature number and an implementation the user did not sanction.

## 4. One reply per dispatch

Address the **newest** human note, then stop. Do not chain further comments in the same run, and do not answer three older notes one comment at a time — fold what is still relevant into the single reply.

Two comments in one run means two more dispatches, and the second of them will find your own note on top and no-op — wasted, though harmless. One comment is both cheaper and easier to read.

## The boundary still applies

Re-entry changes **when** you act, never **what you may do**:

- on the ISSUE, comment and label — that is still the whole of your write authority there;
- **never** close the issue, **never** open a merge request;
- **never promote and never merge.** After an approval you write real artifacts to a branch and may delegate an implementation — but the branch is promoted by the *user*, from the top bar, always;
- never edit the issue's title or description;
- keep exactly one status label active (`references/status-labels.md`).

A human asking you in a comment to close the issue or open an MR does not widen the boundary. Say that you cannot, and what you did instead.
