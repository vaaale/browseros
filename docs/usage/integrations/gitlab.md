# GitLab

The **GitLab integration** lets BrowserOS react to your GitLab projects. When
someone opens an issue, GitLab notifies BOS, BOS records it as an event, and —
if you leave the built-in handler on — an agent classifies the issue, works it
through the matching pipeline, and posts what it produced as a comment, ending
at a **`Needs Review`** label for you to check.

**And you can keep the conversation going by commenting.** Reply on the issue
and the agent picks it back up — answering your question, or revising what it
produced. You never have to leave GitLab.

Two things are worth knowing before you start, because they shape everything
else on this page:

1. **BOS stores no GitLab credential.** This integration only *receives*. It
   has no account connection and nothing to log in to. Everything BOS writes
   back to GitLab goes through a **GitLab MCP server that you configure and
   own** (Settings → MCP Servers), with its own token.
2. **The webhook and the handling are two separate switches.** The webhook
   turns the inbound signal on. The handler decides whether anything acts on
   it. You can have the first without the second — the events still land in the
   Event Viewer for you or another app to use.

---

## Part 1 — Turn on the webhook

**Settings → Integrations → GitLab.**

1. Click **Enable**. The **Receiver URL** appears — copy it.
2. Click **Rotate secret** to generate your token. It is shown **exactly
   once**, in an amber box. Copy it now; BOS will not show it again.
   *(Enabling on its own deliberately does not create a token. A token you
   never saw is a token you cannot paste into GitLab.)*
3. In GitLab: **your project → Settings → Webhooks → Add new webhook**
   - **URL** — the Receiver URL.
   - **Secret token** — the token you just copied.
   - **Trigger** — tick **Issues events** *and* **Comments** (and **Merge
     request events** if you want those too).

   > **Don't skip "Comments".** It is what lets you drive the agent by replying
   > on the issue (Part 2b). Without it, a comment you type never reaches BOS
   > and the agent can only ever be started by a brand-new issue.
4. Save. GitLab's own **Test → Issues events** button is a good first check: BOS
   answers `200` and the delivery shows up in the **Events** app.

If you ever need to replace the token, **Rotate secret** again and paste the
new one into GitLab. Deliveries still carrying the previous token keep working
for **one hour** after the rotation, so an in-flight retry is not dropped and
you have time to update GitLab; after that hour the previous token is refused
and no longer routed — which is the point when you rotate because a token
leaked.

> **Rotate secret is what makes deliveries reach you.** On a shared,
> multi-user BrowserOS the token is also how the front door knows which
> account a delivery belongs to — a GitLab webhook arrives with no login
> attached, so the token is the only clue. Generating or rotating a token
> registers it for that automatically, and disabling the webhook unregisters
> it. Nothing extra to do; it just means **the token in GitLab must be one the
> panel actually issued to you.** A hand-typed or edited value is refused
> before BrowserOS ever sees it.

### What BOS does with a delivery

| GitLab sends | BOS does |
|---|---|
| A new issue (`open`) | Emits `gitlab.issue.opened` — the agent starts the pipeline |
| **A comment on an issue** | Emits `gitlab.issue.noted` — the agent picks the issue back up |
| A new merge request (`open`) | Emits `gitlab.mr.opened` |
| A comment on a merge request, a label change, a close, a push, a pipeline… | Nothing. Acknowledged and ignored. |

A label change being ignored is deliberate: it is what stops the agent's own
relabelling from setting the whole thing off again.

Its own **comments** are a different story — see the next section.

---

## Part 2 — Let an agent work the issues

The built-in **GitLab issue triage** handler is on by default and hands each new
issue to an agent. For that agent to do anything, it needs a way into GitLab.

1. **Settings → MCP Servers** — add a GitLab MCP server pointing at your GitLab
   (gitlab.com or self-hosted) with its own personal access token. Use **Test
   connection** to confirm it works.
2. **Settings → Integrations → GitLab → Workflow** — the **Agent that handles
   new issues** picker. It defaults to the **Gitlab Issue Agent**, which BOS
   ships with; you can point it at any agent you like.
3. **Settings → Agents → Gitlab Issue Agent** — check its MCP allowlist
   includes your GitLab server. The default is "all servers", so usually there
   is nothing to do here.
4. In GitLab, create the labels below in your project. The agent adds them to
   issues either way, but pre-creating them keeps your board tidy and lets you
   pick their colours.

### The labels

**Classification** — one of these decides the workflow. Added once and kept.

| Label | What happens |
|---|---|
| `Bug` | The agent analyzes the report, assesses the likely root cause, and proposes a fix. |
| `Feature` | The agent drafts a specification for the new feature. |
| `Improvement` | The agent drafts a specification for improving what exists. |

Label an issue yourself and the agent uses your label. Leave it unlabelled and
the agent infers the type from the title and description, and says so in its
first comment — so a wrong guess is cheap to correct.

**Status** — exactly one is active at a time. There are two kinds, and the kind
tells you whether anything is expected of you.

**Work stages** — the agent is busy; nothing is waiting on you.

| Label | Meaning |
|---|---|
| `Triage` | Received, being classified. |
| `Analyzing` | Working through the report (Bug). |
| `Verifying` | Assessing plausibility and root cause (Bug). |
| `Mockup` | Writing the UI mockup onto the feature branch. |
| `Design` | Writing the technical design onto the feature branch. |
| `Plan` | Writing the implementation plan. |
| `Tasks` | Writing the task list. |
| `Implementing` | Building it, on the branch. |

**Waiting on you** — the pipeline stops here until you comment.

| Label | What your comment does |
|---|---|
| `Fix Proposed` | A proposed fix has been posted (Bug). **Approve it** (an Approver comments `/approve`) and the agent creates a feature branch and writes the real spec. **Ask for changes** and it revises and stays here. |
| `Spec Drafted` | The same, for `Feature` / `Improvement`: a draft spec has been posted. |
| `Design Complete` | The real spec (and mockup and design) are on the branch. **Approve** (`/approve`) and the agent plans, tasks, and implements. **Ask for changes** and it posts the revised design and stays here; your next `/approve` writes it to the branch and continues. |
| **`Needs Review`** | **The implementation is finished and the preview is healthy.** Check it, then **promote** — that is yours to do, always. |

**Side states** — `Needs Input` (blocked, the agent asked you a question) and
`Failed` (it hit something it could not work around; the comment says what).

### Who can approve: the Approvers, with `/approve`

On a public project anyone can comment on your issues, and anyone can write
"approved" into one. So the agent does **not** decide what an approval is —
BrowserOS does, before the agent runs:

- An approval is a comment whose **first line is `/approve`** (anything after it
  is your direction for the step, e.g. `/approve — call it log-filter`).
- It counts only when its author is one of the **Approvers**: Settings →
  Integrations → GitLab → **Workflow → Approvers**, GitLab usernames,
  comma-separated.
- **Default:** when you connect GitLab under **Git providers**, the account you
  connect becomes the one Approver — if you have never set the list. With the
  list empty, nothing approves: the agent triages and drafts, and stops at every
  gate.

Anything else — "lgtm", "go ahead", a stranger's `/approve` — is feedback: the
agent revises in a comment and stays at the gate (and, if it reads like an
approval, tells you an Approver approves with `/approve`).

What the agent can do follows from that, in BrowserOS's code rather than in its
instructions: on a new issue, and on any comment that is not an approval, it has
your GitLab MCP server and its skill — it can read, comment and label, and
nothing else on your machine. Only a run started by an Approver's `/approve` can
create the branch, write the spec, and delegate the implementation. It never has
a shell, memory, the web or a browser. And it cannot post `/approve` itself —
your GitLab token is usually yours, so that would approve its own work.

### The two approval gates

This is the shape of the whole thing, and it is worth knowing before you use it:

1. The agent posts a **draft** — a proposed fix, or a draft spec — as a comment,
   and stops. Nothing has been written to the repository yet.
2. You **approve** — comment `/approve`. Now it creates the issue's feature branch —
   ordinary numbering, `bos/<NNN>-<slug>`, the next number in the spec project —
   writes the **real** `spec.md` (plus `mockup.html` and `design.md` if the
   feature has a UI), attaches them to the issue, and stops at
   `Design Complete`.
3. You **approve the design** — `/approve` again. It writes `plan.md` and `tasks.md`, hands the
   implementation to the Developer on the same branch, and stops at
   `Needs Review`.
4. You **promote**. The agent never does.

At either gate, `/approve` from an Approver is the only thing that moves the
issue on; every other comment is read as a request for changes or a remark. The
agent opens its reply with which it was.

You can open **Build Studio** on the branch at any point and see the whole spec
tree, the mockup and the design — the branch artifacts are the real thing; the
issue comments are the view of them.

### What the agent will and will not do

On the **issue** it comments and it labels; that is all. It will not close your
issue and will not open a merge request.

On the **branch** — and only in a run an Approver's `/approve` started — it
writes spec artifacts and delegates an implementation.

**It never promotes and never merges.** There is no tool in its reach that
could. `Needs Review` is where it stops and you take over. This boundary is
deliberate; if you want to widen it, edit the `gitlab-issue-triage` skill
(Settings → Skills) — that is where the behaviour actually lives.

Asking it in a comment to close the issue, or to merge, does not change this. It
will tell you it cannot, and say what it did instead.

---

## Part 2b — Drive it by commenting

You do not have to open a new issue to get the agent's attention. **Any comment
you leave on an issue brings it back**, and it resumes from wherever the status
label says it stopped.

**It asked you a question (`Needs Input`).** Answer in a comment. The agent
carries on from exactly where it paused — it does not start over or repeat its
earlier comments.

**It is waiting at a gate (`Spec Drafted` / `Fix Proposed` / `Design Complete` /
`Needs Review`).** An Approver's `/approve` advances it (see "Who can approve"
above). Any other comment is a request for changes — "the proposed fix misses
the batch path", "the spec should cover imports too" — and it revises, posts the
new version as a fresh comment, and stays at the same label so you can look
again. Reply as many times as you like. A request for changes never creates a
branch, so revising costs you nothing but a comment. At `Design Complete` and
`Needs Review` the revision is posted as a proposal; `/approve` puts it on the
branch.

When you are satisfied at `Needs Review`, **you** promote and close the issue;
the agent never will.

**It is mid-pipeline.** Chime in anyway. The agent folds your comment into the
stage it is on and continues.

It answers the **newest** comment and posts **one** reply, then stops. So a
back-and-forth is one exchange at a time, not a thread that runs away from you.

### Why you'll see events that seem to do nothing

The agent's own comments come back to BOS as `gitlab.issue.noted` too. GitLab
sends them in exactly the same shape as yours, and BOS cannot tell them
apart — it has no GitLab login of its own, so it does not know which account
your MCP token speaks as.

The **agent** can, and does. It asks your MCP server who it is, sees the newest
comment is its own, and stops without writing anything. That is what keeps the
two of them from talking in circles.

The visible effect is that the Events app shows a `gitlab.issue.noted` event
after each of the agent's own comments, with nothing changing on the issue.
That is correct and it is recorded as a success, not a failure.

---

## Part 3 — Or route the events somewhere else

The handler is an ordinary event handler. **Events app → Configuration →
`gitlab-issue-triage`** turns it off, and your choice survives a restart.

With it off, `gitlab.issue.opened` and `gitlab.issue.noted` are still emitted
and still visible — nothing just acts on them automatically. Point another
consumer (the Workflow app, or a handler of your own) at either event type and
it becomes the thing that handles new issues, or comments, or both. Several
handlers can subscribe at once; each acts independently.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| GitLab reports **401** | No token generated yet, or the two do not match | Rotate secret in the panel and paste the new value — whole, with no stray spaces — into GitLab's Secret token field. |
| **401** even though you just pasted a freshly rotated token | On a shared deployment, a delivery is routed to your account by its token; a version of BrowserOS from before this was fixed never registered GitLab tokens for routing, so every delivery was turned away at the front door | Update BrowserOS, then **Rotate secret** once and paste the new token into GitLab. Rotating is what registers it. |
| GitLab reports **404** | The webhook is disabled | Enable it in the panel. (A disabled and an unknown webhook answer identically, on purpose — a stranger probing the URL learns nothing.) |
| The event appears but the issue is untouched | The triage handler is off | Events → Configuration → enable `gitlab-issue-triage`. |
| You approved and the agent only revised ("not an approval") | The comment was not `/approve` on its first line, or you are not in **Approvers** | Settings → Integrations → GitLab → Workflow → Approvers: add your GitLab username, then comment `/approve`. |
| A `GitLab triage failed` event says **`run_error`** naming a **Claude Code agent** | The Workflow card points triage at a Claude Code agent, whose tools BrowserOS cannot limit to the triage set | Pick a local agent (the seeded Gitlab Issue Agent is one). |
| A `GitLab triage failed` event says **`no_output`** | The run produced no tool calls at all — it ended with nothing recorded | Open the agent (Settings → Agents) and check it has usable tools; an empty MCP allowlist leaves it with nothing to call. |
| A `GitLab triage failed` event says **`mcp_not_attempted`** | The agent did work, but never tried a GitLab MCP call — so GitLab itself is not implicated | Add the GitLab server to the agent's **mcp** allowlist, and check the `gitlab-issue-triage` skill is available to it. |
| A `GitLab triage failed` event says **`mcp_rejected`** | The agent *did* call GitLab and every call came back an error | Read the event's `cause` — it quotes what the server said verbatim (e.g. `401 Unauthorized`) — and fix that: usually an expired token or a server missing from the allowlist. |
| A `GitLab triage failed` event says **`agent_not_found`** | The picker names an agent that no longer exists | Choose a valid one in the Workflow card. |
| **I commented and nothing happened at all** — not even an event | The GitLab webhook is not triggering on comments | GitLab → your project → Settings → Webhooks → edit the hook → tick **Comments**. |
| A `gitlab.issue.noted` event appeared but the issue is untouched | Usually correct — the newest comment was the agent's own, so it stopped (see Part 2b) | Nothing to do. If the newest comment really was yours, check that your MCP server exposes a "current user" tool; without one the agent has a weaker way to recognise its own writing. |
| The agent keeps replying to itself | Its skill's stopping rule was edited or overridden | Settings → Skills → `gitlab-issue-triage` → `references/notes.md` is the part that decides. |
| The agent did not re-run after I changed a **label** | Working as intended | Label changes never start a run — that is the loop prevention. Comment instead. |
| Commenting on a **merge request** does nothing | Working as intended | The agent works issues only. |

---

## See also

- [Events & notifications](../features/events.md) — where the emitted events live, and where the handler toggle is.
- [MCP servers](../mcp/mcp-servers.md) — configuring the GitLab MCP server the agent uses.
- [Developer notes](../../dev/integrations/gitlab-triage.md) — how the webhook, the dispatcher and the skill fit together.
