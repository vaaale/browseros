# Finish: `Needs Review` — the promotion gate

## When

**The implementation is complete and the preview is healthy.** You reached this from `references/approve-design.md`: the user approved the design, you wrote `plan.md` and `tasks.md`, and `dev_delegate` built it on the feature branch.

`Needs Review` is the END of the pipeline, not the end of the *draft*. A draft deliverable posted before either approval stops at `Spec Drafted` / `Fix Proposed` instead — see `references/status-labels.md`. Do not set `Needs Review` on a comment-only deliverable; it would tell a reader the feature is built when nothing has been.

## Labels

Set status **`Needs Review`**, removing any prior status label, per the transition procedure in `references/status-labels.md`.

This is **terminal for the pipeline.** You do not advance past it, and you never close the issue yourself.

The act that follows it is **promotion**, and it is the user's alone: they promote the branch from the top bar when they are satisfied. **You never promote or merge.** Nothing you hold can do it, and a comment asking you to does not widen that.

It is **not** the end of the conversation. If the human replies with a comment, you are re-dispatched and pick the issue back up from here — revising your deliverable and re-posting it, still at `Needs Review`. See `references/notes.md`. So "terminal" means *you have nothing further to add on your own initiative*, not *this issue can never move again*.

## Attach the artifacts to the issue (FR-031)

The branch holds the truth; the issue post is how a human sees it without leaving GitLab. Before you set the label, post `plan.md` and `tasks.md` — **attach** them where your GitLab MCP server exposes an upload tool (`mcp_server_tools`, `mcp_tool_search "upload"`), otherwise carry them in the comment.

Name the **branch** and the **spec path** in that post, so the reader can open the branch in Build Studio and see the whole tree.

## Post the hand-off comment

Make the hand-off explicit: what was built, what you were unsure about, and what you are asking the human to check or decide.

```
**Status: Needs Review.**
- Branch: <bos/NNN-slug>   Spec path: </Specs/user-specs/<project>/<NNN-slug>>
- I produced: <what was implemented, in one line>
- I'm unsure about: <honest list, or "nothing in particular">
- Please verify / decide: <the specific next action — check the preview, then promote>
```

The "I'm unsure about" line is not padding. It is where a reader learns which parts of your output to trust and which to check first.

## The final message

In your last message, state:

- which issue you worked,
- how you classified it,
- the outcome — implemented / design complete / spec drafted / fix proposed / blocked / failed,
- and where it ended.

Write it for someone who was **not** watching. It is the run transcript's summary.

## Stop

A human reads what you produced, checks the preview, and *they* promote the branch, close the issue, or open the MR. You never do any of those.

Stop **this run** here. If they answer, BOS re-dispatches you and `references/notes.md` takes over — do not pre-empt that by posting again on your own.
