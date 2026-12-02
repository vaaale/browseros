import { test, expect } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { suiteDataDir } from "./rig/env.mjs";

// E2E for 002-gitlab-integration.
//
// What is real here and what is not, deliberately:
//
//   REAL — the webhook receiver (token verification, the object_kind/action
//   filter, the dedup ring, the projection), the event kernel, the
//   `gitlab-issue-triage` core handler and its enable/disable, the dispatcher's
//   agent resolution, and the settings panel.
//
//   STUBBED — the model (the `@@e2e` scripted-turn provider, ridden in on the
//   issue's own description so the dispatcher's composed task carries it) and
//   GitLab itself (`e2e/_fixtures/gitlab-mcp-stub.mjs`, a genuine stdio MCP
//   server that logs every call). A live GitLab round-trip needs a real
//   instance and a real token, which is the quickstart's manual path.
//
// Runs against the dev server's real data dir, like the other suites here, so
// everything it creates — the webhook config + secret, the stub MCP server
// registration, the agent-picker value — is torn down in `afterAll`.
//
// Serial: the tests share ONE webhook config, ONE handler enable flag and ONE
// agent picker. Run in parallel they would fight over all three.
test.describe.configure({ mode: "serial" });

const WEBHOOK_URL = "/api/integrations/webhooks/gitlab/webhooks";
const WEBHOOK_ADMIN = "/api/integrations/gitlab/services/webhooks/webhook";
const HANDLER_ID = "gitlab-issue-triage";
const SEEDED_AGENT_ID = "gitlab-issue-agent";
// The name the seeded agent's allowlist names (`mcp: [playwright, gitlab-mcp]`
// in seed/agents/gitlab-issue-agent): the stub stands where a user's GitLab MCP
// server stands. Registered as anything else, every call is refused with "No
// MCP server … available to this agent" — which this suite could not see while
// the panel test ahead of it failed (serial mode stops at the first failure).
const STUB_SERVER = "gitlab-mcp";

/** A per-run iid space, so a re-run never collides with the dedup ring (which
 *  is keyed on the body) or with a previous run's events. */
const RUN = Math.floor(Math.random() * 100_000);
let nextIid = 0;
function freshIid(): number {
  nextIid += 1;
  return RUN * 100 + nextIid;
}

let token = "";
let stubLog = "";

// ── the scripted agent run ──────────────────────────────────────────────────
//
// EVERY issue this suite opens carries an `@@e2e` script in its DESCRIPTION,
// which the dispatcher copies verbatim into the task it composes, which is
// what `e2eScriptedTurn` matches on. This is not optional decoration: an issue
// WITHOUT one dispatches a run that falls through to the real provider, and
// `src/lib/agent/llm.ts` sends that request with the api key "MISSING" — i.e.
// a real, billable call to whatever the machine is pointed at. An early
// revision of this file left the receiver-only tests unscripted and every run
// produced a live 401 from api.anthropic.com. Do not add an unscripted issue.
//
// R7 WIDENED THAT RULE TO COMMENTS. A note on an issue is now a second trigger
// (`gitlab.issue.noted` → a resume run), so an unscripted NOTE is a live model
// call for exactly the same reason. Every note delivered below either carries
// its own script (on its own LINE — the directive must start a line, and the
// dispatcher embeds the note mid-paragraph) or targets a merge request, which
// re-enters nothing.

const stubCall = (tool: string, args: Record<string, unknown>) => ({
  name: "mcp_tool_call",
  args: { server: STUB_SERVER, tool, args: JSON.stringify(args) },
});

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

/** The default: read the issue once and stop. Enough to make the run
 *  deterministic and to reach GitLab (so the dispatcher records no failure)
 *  without pretending to be a pipeline. */
function ackScript(iid: number): string {
  return script([
    { text: "Acknowledged.", tools: [stubCall("get_issue", { project_id: 42, issue_iid: iid })] },
    { text: "Nothing further." },
  ]);
}

/** The full Bug pipeline, for the one test that asserts on it. */
function triagePipelineScript(iid: number): string {
  return script([
    { text: "Reading the issue.", tools: [stubCall("get_issue", { project_id: 42, issue_iid: iid })] },
    {
      text: "Classified as Bug.",
      tools: [
        stubCall("create_issue_note", { project_id: 42, issue_iid: iid, body: "Classified as **Bug**." }),
        stubCall("update_issue", { project_id: 42, issue_iid: iid, labels: ["Bug", "Triage"] }),
      ],
    },
    {
      text: "Fix proposed.",
      tools: [
        stubCall("create_issue_note", { project_id: 42, issue_iid: iid, body: "Proposed fix: guard the feed latch." }),
        stubCall("update_issue", { project_id: 42, issue_iid: iid, labels: ["Bug", "Needs Review"] }),
      ],
    },
    { text: "Done — the issue is at Needs Review." },
  ]);
}

/** The issue text a human would have written, plus the script. */
function describe(iid: number, scripted: string): string {
  return ["Feeding two cards at once panics the reader.", scripted].join("\n");
}

/** A resume run that answers the human: establish identity, read the thread,
 *  post ONE reply, keep `Needs Review`. */
function resumeScript(iid: number): string {
  return script([
    {
      text: "Working out who I am and reading the thread.",
      tools: [
        stubCall("get_current_user", {}),
        stubCall("get_issue", { project_id: 42, issue_iid: iid }),
        stubCall("list_issue_notes", { project_id: 42, issue_iid: iid }),
      ],
    },
    {
      text: "The newest note is a human's — revising.",
      tools: [
        stubCall("create_issue_note", {
          project_id: 42,
          issue_iid: iid,
          body: "**Status: Needs Review.** Revised: the latch guard now covers mixed-thickness cards.",
        }),
      ],
    },
    { text: "Replied once and stopped." },
  ]);
}

/** The self-terminating run: read enough to recognise the newest note as the
 *  agent's own, then write NOTHING. */
function noOpResumeScript(iid: number): string {
  return script([
    {
      text: "Checking whether that note was mine.",
      tools: [
        stubCall("get_current_user", {}),
        stubCall("list_issue_notes", { project_id: 42, issue_iid: iid }),
      ],
    },
    { text: "The latest note is my own — nothing to do." },
  ]);
}

/** A note whose text carries the script on its OWN line, because that is where
 *  `e2eScriptedTurn` looks: the dispatcher wraps the note into a resume task,
 *  so the directive has to survive being embedded mid-paragraph. An UNSCRIPTED
 *  note now dispatches a real run (R7) — see the warning at the top of this
 *  file; do not add one. */
function noteText(scripted: string): string {
  return ["It is a Model 5 reader, and only with mixed-thickness cards.", scripted].join("\n");
}

// ── payload builders (GitLab's documented webhook shapes) ───────────────────

function issueBody(over: { iid: number; labels?: string[]; description?: string; action?: string; title?: string }) {
  return {
    object_kind: "issue",
    event_type: "issue",
    user: { name: "Ada Lovelace", username: "ada", id: 7 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 90_000 + over.iid,
      iid: over.iid,
      title: over.title ?? `Crash on double feed (${over.iid})`,
      description: over.description ?? describe(over.iid, ackScript(over.iid)),
      state: "opened",
      action: over.action ?? "open",
      url: `https://gitlab.example.com/acme/analytical-engine/-/issues/${over.iid}`,
      labels: (over.labels ?? ["Bug"]).map((title, id) => ({ id, title })),
    },
  };
}

function mrBody(iid: number) {
  return {
    object_kind: "merge_request",
    event_type: "merge_request",
    user: { name: "Grace Hopper", username: "grace", id: 9 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 120_000 + iid,
      iid,
      title: `Guard the card reader (${iid})`,
      description: "Closes the double-feed panic.",
      state: "opened",
      action: "open",
      url: `https://gitlab.example.com/acme/analytical-engine/-/merge_requests/${iid}`,
      source_branch: "fix/double-feed",
      target_branch: "main",
      labels: [],
    },
  };
}

/** A comment on an issue — the R7 re-entry trigger.
 *
 *  The iid lives on the TOP-LEVEL `issue`, not on `object_attributes`: GitLab's
 *  note hook has no `noteable_iid`, and `noteable_id` is the issue's GLOBAL id
 *  (90_000 + iid here, deliberately different from the iid so a receiver that
 *  confused the two would fail this suite rather than pass it by luck). */
function noteBody(over: {
  iid: number;
  note?: string;
  username?: string;
  noteableType?: string;
  /** R8 — the issue's CURRENT labels, on the TOP-LEVEL `issue` (that is where
   *  GitLab puts them; `object_attributes` describes the comment). This is the
   *  GATE SIGNAL the dispatcher reads. */
  issueLabels?: string[];
}) {
  return {
    object_kind: "note",
    event_type: "note",
    user: { name: over.username ?? "Ada Lovelace", username: over.username ?? "ada", id: 7 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 500_000 + over.iid,
      note: over.note ?? "It is a Model 5 reader, and only with mixed-thickness cards.",
      noteable_type: over.noteableType ?? "Issue",
      noteable_id: 90_000 + over.iid,
      action: "create",
      url: `https://gitlab.example.com/acme/analytical-engine/-/issues/${over.iid}#note_555`,
    },
    issue: {
      id: 90_000 + over.iid,
      iid: over.iid,
      title: "Crash on double feed",
      labels: (over.issueLabels ?? ["Bug"]).map((title, id) => ({ id, title })),
    },
  };
}

/** The same hook for a comment on a merge request. MRs get no built-in
 *  workflow (Q1), so this must re-enter nothing. */
function mrNoteBody(iid: number) {
  return {
    object_kind: "note",
    event_type: "note",
    user: { name: "Grace Hopper", username: "grace", id: 9 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 600_000 + iid,
      note: "Looks good to me.",
      noteable_type: "MergeRequest",
      noteable_id: 120_000 + iid,
      action: "create",
      url: `https://gitlab.example.com/acme/analytical-engine/-/merge_requests/${iid}#note_1`,
    },
    merge_request: { id: 120_000 + iid, iid, title: "Guard the card reader" },
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

async function deliver(request: APIRequestContext, body: unknown, headers: Record<string, string> = {}) {
  const res = await request.post(WEBHOOK_URL, {
    headers: { "Content-Type": "application/json", "X-Gitlab-Event": "Issue Hook", ...headers },
    data: body,
  });
  return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
}

/** The LIST view carries no payload (EventSummaryView) — only the detail view
 *  does. Both are used: the list to find the event, the detail to assert on
 *  what it carries. The `summary` is what makes the list usable for matching,
 *  and every type this suite waits on puts the issue's iid in it. */
interface EventRow {
  id: string;
  type: string;
  summary: string;
  handlersTotal: number;
}

interface EventDetail extends EventRow {
  payload: Record<string, unknown>;
  history: { handlerId: string; status: string }[];
}

async function queryEvents(request: APIRequestContext, type: string): Promise<EventRow[]> {
  const res = await request.get(`/api/events?type=${encodeURIComponent(type)}&limit=100`);
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { events?: EventRow[] };
  return body.events ?? [];
}

async function getEvent(request: APIRequestContext, id: string): Promise<EventDetail> {
  const res = await request.get(`/api/events/${encodeURIComponent(id)}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as EventDetail;
}

/** Poll for an event of `type` whose summary names `iid`. GitLab's own
 *  shorthand is `#` for an issue and `!` for a merge request, and the summaries
 *  follow it, so both prefixes are accepted. Returns null on timeout — "no
 *  event appeared" is an assertion this suite makes often. */
async function waitForEvent(
  request: APIRequestContext,
  type: string,
  iid: number,
  timeoutMs = 20_000,
): Promise<EventDetail | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = (await queryEvents(request, type)).find(
      (e) => e.summary.includes(`#${iid}`) || e.summary.includes(`!${iid}`),
    );
    if (match) return getEvent(request, match.id);
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}

/** Which handlers the kernel actually dispatched this event to. Empty ⇒ no
 *  active handler matched, which is what "the event was emitted but nothing
 *  ran" looks like from outside. */
function dispatchedTo(event: EventDetail): string[] {
  return [...new Set(event.history.map((h) => h.handlerId))];
}

async function setHandlerEnabled(request: APIRequestContext, enabled: boolean) {
  const res = await request.post("/api/events/handlers", {
    data: { handlerId: HANDLER_ID, ownerId: "core", enabled },
  });
  expect(res.ok()).toBeTruthy();
}

async function setTriageAgent(request: APIRequestContext, agentId: string) {
  const res = await request.patch("/api/integrations/gitlab", {
    data: { services: { webhooks: { config: { triageAgentId: agentId } } } },
  });
  expect(res.ok()).toBeTruthy();
}

/** Who may approve (Settings → Integrations → GitLab → Workflow → Approvers):
 *  only an Approver's `/approve` comment unlocks the branch and the delegation. */
async function setApprovers(request: APIRequestContext, approvers: string[]) {
  const res = await request.patch("/api/integrations/gitlab", {
    data: { services: { webhooks: { config: { approvers } } } },
  });
  expect(res.ok()).toBeTruthy();
}

async function markRead(request: APIRequestContext, eventId: string) {
  await request.post(`/api/events/${encodeURIComponent(eventId)}/read`);
}

/** The per-issue ghost conversation the R8 dispatcher seeds (data-model §8).
 *  Derived exactly as `pipelineConversationId` does — spelled out here rather
 *  than imported, because an e2e asserting on a value it imported from the code
 *  under test would agree with a wrong implementation. */
function ghostConversationId(iid: number): string {
  return `c-gitlab-issue-42-${iid}`;
}

/** The feature branch bound to that conversation, or undefined. Read straight
 *  off the conversation file — the same uncached read every `file_*` call
 *  makes, so this asserts what the AGENT would resolve, not a copy of it. */
async function boundFeatureBranch(request: APIRequestContext, iid: number): Promise<string | undefined> {
  const res = await request.get(
    `/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${ghostConversationId(iid)}.json`)}`,
  );
  if (!res.ok()) return undefined;
  const { content } = (await res.json()) as { content?: string };
  if (!content) return undefined;
  const parsed = JSON.parse(content) as { activeFeatureBranch?: string };
  return parsed.activeFeatureBranch;
}

/** Wait for the ghost conversation to carry a branch (the mid-run bind is
 *  fire-and-forget, like the dispatch itself). Returns undefined on timeout,
 *  which is an assertion this suite makes deliberately. */
async function waitForBoundBranch(
  request: APIRequestContext,
  iid: number,
  timeoutMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const branch = await boundFeatureBranch(request, iid);
    if (branch) return branch;
    if (Date.now() > deadline) return undefined;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function deleteGhostConversation(request: APIRequestContext, iid: number): Promise<void> {
  await request.post("/api/fs", {
    data: { op: "delete", path: `/Documents/Chats/${ghostConversationId(iid)}.json` },
  });
}

/** How many feature dirs a `user-specs` project holds right now. The
 *  no-branch-on-feedback assertion is made against this number: a burnt feature
 *  number is invisible in the labels and the comments, and shows up only here. */
async function featureDirCount(request: APIRequestContext, project: string): Promise<number> {
  const res = await request.get(`/api/fs?op=list&path=${encodeURIComponent(`/Specs/user-specs/${project}`)}`);
  if (!res.ok()) return -1;
  const { entries } = (await res.json()) as { entries?: { name: string; type: string }[] };
  return (entries ?? []).filter((e) => e.type === "dir").length;
}

async function stubCalls(): Promise<{ tool: string; args: Record<string, unknown> }[]> {
  const raw = await fs.readFile(stubLog, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> });
}

// ── setup / teardown ────────────────────────────────────────────────────────

test.beforeAll(async ({ request }) => {
  // The webhook, enabled WITHOUT minting a secret (ADR-1b) — the panel's
  // Generate token is a rotate, so this also proves "enabled, no token" is a
  // real state rather than an accident.
  const enabled = await request.post(WEBHOOK_ADMIN, { data: { action: "enable", mintSecret: false } });
  expect(enabled.ok()).toBeTruthy();
  expect(((await enabled.json()) as { hasSecret: boolean }).hasSecret).toBe(false);

  const rotated = await request.post(WEBHOOK_ADMIN, { data: { action: "rotate" } });
  expect(rotated.ok()).toBeTruthy();
  token = ((await rotated.json()) as { primary: string }).primary;
  expect(token).toBeTruthy();

  // The stand-in GitLab MCP server. Registered for real, so the dispatcher's
  // "did any mcp_tool_call succeed?" check is answered by a real call.
  stubLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "bos-gitlab-e2e-")), "calls.jsonl");
  await fs.writeFile(stubLog, "", "utf8");
  const added = await request.post("/api/mcp", {
    data: {
      name: STUB_SERVER,
      description: "E2E stand-in for a GitLab MCP server.",
      transport: "stdio",
      command: "node",
      args: [path.resolve("e2e/_fixtures/gitlab-mcp-stub.mjs")],
      env: {
        BOS_GITLAB_STUB_LOG: stubLog,
        BOS_GITLAB_STUB_ISSUE: JSON.stringify({
          project_id: 42,
          iid: 0,
          title: "Crash on double feed",
          description: "Feeding two cards at once panics the reader.",
          labels: ["Bug"],
        }),
      },
    },
  });
  expect(added.ok()).toBeTruthy();

  await setHandlerEnabled(request, true);
  await setTriageAgent(request, SEEDED_AGENT_ID);
});

test.afterAll(async ({ request }) => {
  await setHandlerEnabled(request, true);
  await setTriageAgent(request, SEEDED_AGENT_ID);
  await request.delete(`/api/mcp?name=${encodeURIComponent(STUB_SERVER)}`);
  // Full teardown: disables the webhook AND drops the minted secret, so the
  // deployment is left exactly as this suite found it.
  await request.post(WEBHOOK_ADMIN, { data: { action: "delete" } });
});

// ── US1: the panel ──────────────────────────────────────────────────────────

async function openGitLabPanel(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Integrations", exact: true }).click();
  // The integration's own row, by role: while the list is still loading, the
  // first text "GitLab" on the tab is the Git Providers card's label below it,
  // which opens nothing.
  await win.getByRole("button", { name: /^GitLab .*services enabled$/ }).click();
  await expect(win.getByTestId("gitlab-detail-view")).toBeVisible();
  return win;
}

test("US1: the panel is GitLab's own view — webhook, workflow and labels, no OAuth and no MCP status", async ({
  page,
}) => {
  const win = await openGitLabPanel(page);

  await expect(win.getByTestId("webhook-section")).toBeVisible();
  await expect(win.getByTestId("gitlab-workflow-section")).toBeVisible();
  await expect(win.getByTestId("gitlab-labels-reference")).toBeVisible();
  await expect(win.getByText("This is the webhook only")).toBeVisible();

  // The generic detail view would render an OAuth connect card and — because
  // "gitlab" is ALSO a git-remote OAuth provider id — its client-id/secret
  // fields. Neither belongs on a webhook-only integration (ADR-6 / §9 F2).
  await expect(win.getByRole("button", { name: /^Connect$/ })).toHaveCount(0);
  await expect(win.getByText(/client secret/i)).toHaveCount(0);
  await expect(win.getByText(/OAuth/i)).toHaveCount(0);

  // MCP is the AGENT's dependency, not the webhook's (R4) — the panel must not
  // imply otherwise by showing server status here.
  await expect(win.getByText(/MCP server/i).first()).toBeVisible(); // the Workflow card's one-line note…
  await expect(win.getByRole("button", { name: /Test connection/i })).toHaveCount(0); // …but no status surface.

  // The receiver URL, and the agent picker defaulting to the seeded agent.
  await expect(win.getByText(WEBHOOK_URL)).toBeVisible();
  await expect(win.getByTestId("gitlab-agent-picker")).toHaveValue(SEEDED_AGENT_ID);
});

test("US1: enabling mints nothing; Generate token reveals a secret exactly once", async ({ page, request }) => {
  // Start from a clean slate for this one assertion, then restore the token the
  // rest of the suite delivers with.
  await request.post(WEBHOOK_ADMIN, { data: { action: "delete" } });
  const win = await openGitLabPanel(page);

  const section = win.getByTestId("webhook-section");
  await section.getByRole("button", { name: "Enable" }).click();
  await expect(section.getByText("Enabled", { exact: true })).toBeVisible();
  // ADR-1b: enable does NOT mint. A secret minted here would never be shown.
  await expect(section.getByText("Secret set", { exact: true })).toHaveCount(0);

  await section.getByRole("button", { name: /Rotate secret/ }).click();
  const reveal = section.getByText(/visible once/i);
  await expect(reveal).toBeVisible();
  await expect(section.getByText("Secret set", { exact: true })).toBeVisible();

  // Re-read the panel: the plaintext is gone for good, only the badge remains.
  await page.reload();
  const reopened = await openGitLabPanel(page);
  await expect(reopened.getByTestId("webhook-section").getByText("Secret set", { exact: true })).toBeVisible();
  await expect(reopened.getByTestId("webhook-section").getByText(/visible once/i)).toHaveCount(0);

  const rotated = await request.post(WEBHOOK_ADMIN, { data: { action: "rotate" } });
  token = ((await rotated.json()) as { primary: string }).primary;
});

// ── US1: the receiver ───────────────────────────────────────────────────────

test("US1: a wrong token is 401 and a byte-identical retry is acked without a second event", async ({ request }) => {
  const iid = freshIid();
  const body = issueBody({ iid });

  const rejected = await deliver(request, body, { "X-Gitlab-Token": "not-the-token" });
  expect(rejected.status).toBe(401);
  expect(await waitForEvent(request, "gitlab.issue.opened", iid, 1_500)).toBeNull();

  const accepted = await deliver(request, body, { "X-Gitlab-Token": token });
  expect(accepted.status).toBe(200);
  expect(accepted.body).toMatchObject({ ok: true, emitted: 1 });

  // GitLab retries on a slow response; the same bytes must not produce a second
  // event (FR-008).
  const retry = await deliver(request, body, { "X-Gitlab-Token": token });
  expect(retry.status).toBe(200);
  expect(retry.body).toMatchObject({ dedup: true, emitted: 0 });

  const emitted = (await queryEvents(request, "gitlab.issue.opened")).filter((e) => e.summary.includes(`#${iid}`));
  expect(emitted).toHaveLength(1);
  await markRead(request, emitted[0].id);
});

test("US4: a new merge request emits gitlab.mr.opened and the triage handler does not run for it (Q1)", async ({
  request,
}) => {
  const iid = freshIid();
  const res = await deliver(request, mrBody(iid), { "X-Gitlab-Token": token });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ emitted: 1 });

  const event = await waitForEvent(request, "gitlab.mr.opened", iid);
  expect(event).not.toBeNull();
  expect(event!.payload).toMatchObject({
    projectId: 42,
    iid,
    sourceBranch: "fix/double-feed",
    targetBranch: "main",
  });
  expect(event!.summary).toContain(`MR !${iid}`);

  // The handler is registered for the exact `gitlab.issue.opened` type, so it
  // is not even in this event's active set.
  expect(dispatchedTo(event!)).not.toContain(HANDLER_ID);
  expect(event!.handlersTotal).toBe(0);
  await markRead(request, event!.id);
});

test("Polish: the agent's own relabel does not emit a new issue-opened (FR-020)", async ({ request }) => {
  const iid = freshIid();

  const relabel = await deliver(request, issueBody({ iid, action: "update", labels: ["Bug", "Analyzing"] }), {
    "X-Gitlab-Token": token,
  });
  expect(relabel.status).toBe(200);
  expect(relabel.body).toMatchObject({ emitted: 0 });

  // A comment on a MERGE REQUEST is the other half: same `object_kind`, and
  // re-entry is deliberately issues-only (Q1).
  const mrNote = await deliver(request, mrNoteBody(iid), { "X-Gitlab-Token": token });
  expect(mrNote.status).toBe(200);
  expect(mrNote.body).toMatchObject({ emitted: 0 });

  expect(await waitForEvent(request, "gitlab.issue.opened", iid, 1_500)).toBeNull();
  expect(await waitForEvent(request, "gitlab.issue.noted", iid, 1_500)).toBeNull();
});

// ── US3: the two switches are independent ───────────────────────────────────

test("US3: with the handler disabled the event is still emitted and nothing is dispatched (FR-018)", async ({
  request,
}) => {
  await setHandlerEnabled(request, false);
  const iid = freshIid();
  try {
    expect((await deliver(request, issueBody({ iid }), { "X-Gitlab-Token": token })).body).toMatchObject({
      emitted: 1,
    });

    const event = await waitForEvent(request, "gitlab.issue.opened", iid);
    expect(event).not.toBeNull();
    // Emitted and visible — but with no active handler, nothing was dispatched.
    expect(dispatchedTo(event!)).not.toContain(HANDLER_ID);
    expect(event!.handlersTotal).toBe(0);
    await markRead(request, event!.id);
  } finally {
    await setHandlerEnabled(request, true);
  }
});

test("US2: a missing agent fails gracefully — the event survives and the cause is recorded", async ({ request }) => {
  await setTriageAgent(request, "bos-e2e-no-such-agent");
  const iid = freshIid();
  try {
    expect((await deliver(request, issueBody({ iid }), { "X-Gitlab-Token": token })).body).toMatchObject({
      emitted: 1,
    });
    const opened = await waitForEvent(request, "gitlab.issue.opened", iid);
    expect(opened).not.toBeNull();
    expect(dispatchedTo(opened!)).toContain(HANDLER_ID);

    const failed = await waitForEvent(request, "com.bos.gitlab.triage.failed", iid);
    expect(failed, "the dispatcher must record why it could not act").not.toBeNull();
    expect(failed!.payload).toMatchObject({ reason: "agent_not_found", agentId: "bos-e2e-no-such-agent", iid });

    await markRead(request, opened!.id);
    await markRead(request, failed!.id);
  } finally {
    await setTriageAgent(request, SEEDED_AGENT_ID);
  }
});

// ── US2: the whole loop ─────────────────────────────────────────────────────

test("US2: a new Bug issue is dispatched to the agent, which comments and relabels it to Needs Review", async ({
  request,
}) => {
  test.setTimeout(120_000);

  // The seeded agent is what the picker defaults to; if it is absent the
  // feature is broken for every user, so assert rather than skip.
  const agents = (await (await request.get("/api/subagents")).json()) as { subAgents?: { id: string }[] };
  expect(
    (agents.subAgents ?? []).some((a) => a.id === SEEDED_AGENT_ID),
    `${SEEDED_AGENT_ID} should be seeded from seed/agents/ at boot`,
  ).toBe(true);

  const iid = freshIid();
  const before = (await stubCalls()).length;

  expect(
    (await deliver(request, issueBody({ iid, description: describe(iid, triagePipelineScript(iid)) }), { "X-Gitlab-Token": token }))
      .body,
  ).toMatchObject({ emitted: 1 });

  const opened = await waitForEvent(request, "gitlab.issue.opened", iid);
  expect(opened).not.toBeNull();
  expect(opened!.summary).toContain(`issue #${iid}`);

  // The dispatch is fire-and-forget, so the proof it happened is the stub
  // GitLab server being called — a real MCP round trip through the real gateway.
  const deadline = Date.now() + 90_000;
  let calls = await stubCalls();
  while (calls.length - before < 5 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1_000));
    calls = await stubCalls();
  }
  const mine = calls.slice(before).filter((c) => c.args.issue_iid === iid);

  expect(mine.map((c) => c.tool)).toContain("get_issue");
  expect(mine.map((c) => c.tool)).toContain("create_issue_note");
  const labelWrites = mine.filter((c) => c.tool === "update_issue");
  expect(labelWrites.length).toBeGreaterThan(0);
  // Ends at the terminal state, with the classification label still on.
  expect(labelWrites.at(-1)!.args.labels).toEqual(["Bug", "Needs Review"]);

  // A run that reached GitLab is a success — no failure event for this issue.
  const failures = await queryEvents(request, "com.bos.gitlab.triage.failed");
  expect(failures.filter((f) => f.summary.includes(`#${iid}`))).toHaveLength(0);

  await markRead(request, opened!.id);
});

// ── R7: driving the pipeline from GitLab by commenting ──────────────────────

test("R7: a human comment re-enters the pipeline, and the agent's own note self-terminates", async ({ request }) => {
  test.setTimeout(180_000);

  const iid = freshIid();
  const before = (await stubCalls()).length;

  // ── the human's comment → a resume run that replies once ────────────────
  const noted = await deliver(request, noteBody({ iid, note: noteText(resumeScript(iid)) }), {
    "X-Gitlab-Token": token,
  });
  expect(noted.status).toBe(200);
  expect(noted.body).toMatchObject({ ok: true, emitted: 1 });

  const event = await waitForEvent(request, "gitlab.issue.noted", iid);
  expect(event, "a comment on an issue emits gitlab.issue.noted (FR-022)").not.toBeNull();
  expect(event!.summary).toBe(`comment on issue #${iid}`);
  expect(event!.payload).toMatchObject({
    projectId: 42,
    // The projection's whole job: the PROJECT-SCOPED number, taken from the
    // top-level `issue`. `noteable_id` (90_000 + iid) is a different number
    // and would send the agent to a different issue.
    iid,
    author: { username: "ada" },
  });
  expect(event!.payload.note, "the note text rides along").toContain("Model 5 reader");

  // The same handler that takes a new issue takes this — that is what the
  // `gitlab.issue.*` prefix subscription buys.
  expect(dispatchedTo(event!)).toContain(HANDLER_ID);

  // …and it really resumed: identity, the thread, then ONE reply.
  const replyDeadline = Date.now() + 120_000;
  let calls = await stubCalls();
  while (!calls.slice(before).some((c) => c.tool === "create_issue_note") && Date.now() < replyDeadline) {
    await new Promise((r) => setTimeout(r, 1_000));
    calls = await stubCalls();
  }
  const resumeCalls = calls.slice(before);
  expect(resumeCalls.map((c) => c.tool), "it established its own identity first").toContain("get_current_user");
  expect(resumeCalls.map((c) => c.tool), "and read the thread").toContain("list_issue_notes");
  const replies = resumeCalls.filter((c) => c.tool === "create_issue_note");
  expect(replies, "exactly one reply per dispatch").toHaveLength(1);
  expect(String(replies[0].args.body)).toContain("Needs Review");
  // Re-entry must not have widened the boundary: no label wipe, no close.
  expect(resumeCalls.map((c) => c.tool)).not.toContain("close_issue");

  await markRead(request, event!.id);

  // ── the agent's own note comes back → a run that writes NOTHING ─────────
  //
  // This is the cost and the containment of R7 in one delivery: the reply just
  // posted arrives as another `gitlab.issue.noted`, indistinguishable on the
  // wire, and the loop stops because the AGENT stops — not because the
  // receiver filtered anything.
  const noOpFrom = (await stubCalls()).length;
  const ownIid = freshIid();
  const own = await deliver(
    request,
    noteBody({
      iid: ownIid,
      username: "bos-bot",
      note: noteText(noOpResumeScript(ownIid)),
    }),
    { "X-Gitlab-Token": token },
  );
  expect(own.body).toMatchObject({ emitted: 1 });

  const ownEvent = await waitForEvent(request, "gitlab.issue.noted", ownIid);
  expect(ownEvent, "the receiver cannot tell the agent's note from a human's").not.toBeNull();

  const noOpDeadline = Date.now() + 120_000;
  let after = await stubCalls();
  while (
    !after.slice(noOpFrom).some((c) => c.tool === "list_issue_notes") &&
    Date.now() < noOpDeadline
  ) {
    await new Promise((r) => setTimeout(r, 1_000));
    after = await stubCalls();
  }
  const noOpCalls = after.slice(noOpFrom);
  expect(noOpCalls.map((c) => c.tool), "it still READ GitLab").toContain("list_issue_notes");
  expect(noOpCalls.map((c) => c.tool), "but wrote nothing — no comment").not.toContain("create_issue_note");
  expect(noOpCalls.map((c) => c.tool), "and no label change").not.toContain("update_issue");

  // The part that would otherwise make R7 unusable: a deliberate no-op must be
  // a SUCCESS. Reporting it as a failure would raise one spurious
  // `triage.failed` for every comment the agent has ever posted.
  const failures = await queryEvents(request, "com.bos.gitlab.triage.failed");
  expect(failures.filter((f) => f.summary.includes(`#${ownIid}`)), "a no-op resume is not a failure").toHaveLength(0);

  await markRead(request, ownEvent!.id);
});

// ── R8 (T045): the approval path ────────────────────────────────────────────
//
// WHAT THESE COVER, AND WHAT THEY DELIBERATELY DO NOT.
//
// The `@@e2e` provider scripts the model's TURNS — its text and its tool CALLS
// — and then the loop executes those tools FOR REAL. There is no facility for
// scripting a tool RESULT, and adding one would defeat the purpose: a faked
// `dev_delegate` result would assert that the agent asked for an
// implementation, not that one happened.
//
// That cuts the R8 acceptance in two:
//
//   COVERED HERE — everything up to and including the branch BIND. The webhook
//   carries the gate labels, the dispatcher seeds the per-issue ghost
//   conversation and runs the agent on it, and a real `gitlab_start_feature`
//   call binds a real ORDINARY `bos/<NNN>-<slug>` to that conversation
//   mid-run. Plus the two negative cases, which are the ones with teeth: a
//   FEEDBACK comment and a NO-OP must bind nothing and burn no number.
//
//   NOT COVERED HERE — the artifact writes (`spec.md`/`mockup.html`/
//   `design.md`/`plan.md`/`tasks.md`) and `dev_delegate`. Both are real when
//   executed: a `file_write` under `/Specs/user-specs` on the bound branch asks
//   the Supervisor to provision a worktree, which MATERIALISES an ordinary
//   `bos/NNN-slug` branch plus its data clone on whatever deployment the suite
//   is pointed at — indistinguishable from real work, and exactly the accident
//   AGENTS.md §3 records (18 fixture branches found on a production box).
//   `dev_delegate` would additionally launch a real Developer run. Neither can
//   be made safe by scripting, because scripting stops at the call.
//
//   Those two steps are covered where they can be observed without side
//   effects: the mid-run bind → `file_write` seam is driven end to end against
//   a sandboxed SpecFS in
//   `src/lib/assistant/tools/server/__tests__/gitlab-feature-branch.test.ts`
//   ("a MID-RUN bind is visible to the very next file_write"), and the full
//   artifact pass is the quickstart's manual path (R8 Parts 2a–2d).
//
// Every fixture below carries its own `@@e2e` script, for the reason at the top
// of this file: an unscripted note is a live, billable model call.

/** Approval at gate 1: read the thread, judge the note an approval, and create
 *  the feature branch. Stops there — see the block above for why the artifact
 *  writes are not scripted. */
function approvalScript(iid: number): string {
  return script([
    {
      text: "Establishing identity and reading the thread.",
      tools: [
        stubCall("get_current_user", {}),
        stubCall("get_issue", { project_id: 42, issue_iid: iid }),
        stubCall("list_issue_notes", { project_id: 42, issue_iid: iid }),
      ],
    },
    {
      text: "Reading this as an approval — creating the feature branch.",
      tools: [{ name: "gitlab_start_feature", args: { project: R8_PROJECT, slug: R8_SLUG } }],
    },
    {
      text: "Branch created; reporting it on the issue.",
      tools: [
        stubCall("create_issue_note", {
          project_id: 42,
          issue_iid: iid,
          body: "**Reading this as approval.** Created the feature branch and starting the spec.",
        }),
      ],
    },
    { text: "Stopping here." },
  ]);
}

/** FEEDBACK at gate 1: revise, re-post, stay — and never call
 *  `gitlab_start_feature`. This is the case that protects the feature-number
 *  space, and it is invisible in the labels: the only way to see the mistake is
 *  that a number was consumed. */
function feedbackScript(iid: number): string {
  return script([
    {
      text: "Establishing identity and reading the thread.",
      tools: [
        stubCall("get_current_user", {}),
        stubCall("get_issue", { project_id: 42, issue_iid: iid }),
        stubCall("list_issue_notes", { project_id: 42, issue_iid: iid }),
      ],
    },
    {
      text: "Reading this as feedback — revising and staying at the gate.",
      tools: [
        stubCall("create_issue_note", {
          project_id: 42,
          issue_iid: iid,
          body: "**Reading this as feedback.** Revised draft spec: the filter is per-column.",
        }),
      ],
    },
    { text: "Stayed at Spec Drafted; no branch created." },
  ]);
}

/** The project and slug the approval fixture asks for. A project that does not
 *  exist would make `gitlab_start_feature` refuse, and the test would pass for
 *  the wrong reason — so the test asserts the project resolves first. */
// The suite's OWN Project (AGENTS.md §3: e2e bundles its fixtures). It was
// "integrations", which exists only in a seeded store: on the rig, whose stores
// start empty, `gitlab_start_feature` refused with `No project "integrations"`.
const R8_PROJECT = "e2e-002-gitlab";
const R8_PROJECT_DIR = path.join(suiteDataDir(process.env), "specs", "user-specs", R8_PROJECT);

test.beforeAll(async () => {
  // On base, where a Project lives; no BOS API writes base (every user-specs
  // write needs a feature branch), so it is a fixture file, as in e2e/037.
  await fs.mkdir(R8_PROJECT_DIR, { recursive: true });
  await fs.writeFile(path.join(R8_PROJECT_DIR, "project.json"), JSON.stringify({ label: "E2E 002 GitLab" }) + "\n");
});
test.afterAll(async () => {
  await fs.rm(R8_PROJECT_DIR, { recursive: true, force: true });
});

/** Whether user-specs lists the Project — the product's view, not the fixture's
 *  file. A missing Project lists as empty, so a feature count cannot say. */
async function projectListed(request: APIRequestContext, project: string): Promise<boolean> {
  const res = await request.get(`/api/fs?op=list&path=${encodeURIComponent("/Specs/user-specs")}`);
  if (!res.ok()) return false;
  const { entries } = (await res.json()) as { entries?: { name: string; type: string }[] };
  return (entries ?? []).some((e) => e.type === "dir" && e.name === project);
}
const R8_SLUG = "e2e-gitlab-approval";

test("R8: an APPROVAL at a gate binds an ORDINARY feature branch to the issue's conversation", async ({
  request,
}) => {
  test.setTimeout(180_000);

  const iid = freshIid();
  const before = (await stubCalls()).length;
  const project = R8_PROJECT;
  // If this project is absent the tool refuses and the assertions below would
  // be vacuous. Assert the precondition rather than skipping on it.
  expect(await projectListed(request, project), `the ${project} project exists`).toBe(true);

  try {
    // An approval is the `/approve` command from an Approver — decided by the
    // dispatcher, which then gives the run its branch tool. "ada" (the note's
    // author) is made one here.
    await setApprovers(request, ["ada"]);
    const noted = await deliver(
      request,
      noteBody({
        iid,
        issueLabels: ["Feature", "Spec Drafted"],
        note: ["/approve", noteText(approvalScript(iid))].join("\n"),
      }),
      { "X-Gitlab-Token": token },
    );
    expect(noted.body).toMatchObject({ ok: true, emitted: 1 });

    const event = await waitForEvent(request, "gitlab.issue.noted", iid);
    expect(event).not.toBeNull();
    // R8/FR-022 — the gate signal reached the event. Without it a consumer
    // cannot tell a comment on a gate from a comment mid-pipeline.
    expect(event!.payload.issueLabels, "the issue's current labels ride along").toEqual([
      "Feature",
      "Spec Drafted",
    ]);
    expect(dispatchedTo(event!)).toContain(HANDLER_ID);

    // The ghost conversation is seeded and the branch is bound DURING the run —
    // the agent was already running when `gitlab_start_feature` was called.
    const branch = await waitForBoundBranch(request, iid, 150_000);
    expect(branch, "gitlab_start_feature bound a branch to the issue's conversation").toBeTruthy();

    // SC-009 — ORDINARY naming. The number is the project's next one, and the
    // name is emphatically NOT the self-heal shape.
    expect(branch).toMatch(/^bos\/\d{3}-e2e-gitlab-approval$/);
    expect(branch, "never self-heal naming").not.toContain("self-heal");

    // It reached GitLab and replied once, stating its reading of the comment.
    const calls = (await stubCalls()).slice(before).filter((c) => c.args.issue_iid === iid);
    const replies = calls.filter((c) => c.tool === "create_issue_note");
    expect(replies, "exactly one reply per dispatch").toHaveLength(1);
    expect(String(replies[0].args.body)).toMatch(/approval/i);

    // …and a run that reached GitLab is a success.
    const failures = await queryEvents(request, "com.bos.gitlab.triage.failed");
    expect(failures.filter((f) => f.summary.includes(`#${iid}`))).toHaveLength(0);

    await markRead(request, event!.id);
  } finally {
    // The bind is the only thing this test leaves behind: no git ref was
    // created (the ref is lazy, on the first dev_delegate) and no feature dir
    // was written, so dropping the conversation removes it entirely.
    await deleteGhostConversation(request, iid);
    await setApprovers(request, []);
  }
});

test("R8: FEEDBACK at a gate revises and stays — no branch, and no feature number burnt", async ({
  request,
}) => {
  test.setTimeout(180_000);

  const iid = freshIid();
  const before = (await stubCalls()).length;
  // The number the next REAL feature would get. A branch created on feedback
  // does not show up in the labels or the comments — this count is the only
  // place the mistake is visible.
  const dirsBefore = await featureDirCount(request, R8_PROJECT);

  try {
    const noted = await deliver(
      request,
      noteBody({
        iid,
        issueLabels: ["Feature", "Spec Drafted"],
        note: noteText(feedbackScript(iid)),
      }),
      { "X-Gitlab-Token": token },
    );
    expect(noted.body).toMatchObject({ ok: true, emitted: 1 });

    const event = await waitForEvent(request, "gitlab.issue.noted", iid);
    expect(event).not.toBeNull();

    // Wait for the reply, which is how we know the run finished.
    const deadline = Date.now() + 150_000;
    let calls = await stubCalls();
    while (
      !calls.slice(before).some((c) => c.tool === "create_issue_note" && c.args.issue_iid === iid) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 1_000));
      calls = await stubCalls();
    }

    const mine = calls.slice(before).filter((c) => c.args.issue_iid === iid);
    const replies = mine.filter((c) => c.tool === "create_issue_note");
    expect(replies, "it revised and re-posted, once").toHaveLength(1);
    expect(String(replies[0].args.body)).toMatch(/feedback/i);
    // It STAYED: no label transition at all.
    expect(mine.map((c) => c.tool), "the gate label is unchanged").not.toContain("update_issue");

    expect(
      await boundFeatureBranch(request, iid),
      "feedback must not bind a branch",
    ).toBeUndefined();
    expect(
      await featureDirCount(request, R8_PROJECT),
      "and must not consume a feature number",
    ).toBe(dirsBefore);

    await markRead(request, event!.id);
  } finally {
    await deleteGhostConversation(request, iid);
  }
});

test("R8: the agent's OWN note at a gate does nothing at all — and is not a failure", async ({ request }) => {
  test.setTimeout(180_000);

  const iid = freshIid();
  const before = (await stubCalls()).length;
  const dirsBefore = await featureDirCount(request, R8_PROJECT);

  try {
    const own = await deliver(
      request,
      noteBody({
        iid,
        username: "bos-bot",
        issueLabels: ["Feature", "Design Complete"],
        note: noteText(noOpResumeScript(iid)),
      }),
      { "X-Gitlab-Token": token },
    );
    expect(own.body).toMatchObject({ emitted: 1 });

    const event = await waitForEvent(request, "gitlab.issue.noted", iid);
    expect(event, "the receiver still cannot tell the agent's note from a human's").not.toBeNull();

    const deadline = Date.now() + 150_000;
    let after = await stubCalls();
    while (!after.slice(before).some((c) => c.tool === "list_issue_notes") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1_000));
      after = await stubCalls();
    }

    const noOpCalls = after.slice(before);
    expect(noOpCalls.map((c) => c.tool), "it still READ GitLab").toContain("list_issue_notes");
    expect(noOpCalls.map((c) => c.tool), "but posted nothing").not.toContain("create_issue_note");
    expect(noOpCalls.map((c) => c.tool), "and changed no label").not.toContain("update_issue");

    // R8's addition to the R7 no-op contract: being at a GATE must not tempt
    // it into advancing. Nothing bound, nothing numbered.
    expect(await boundFeatureBranch(request, iid), "no branch on a no-op").toBeUndefined();
    expect(await featureDirCount(request, R8_PROJECT), "no number on a no-op").toBe(dirsBefore);

    const failures = await queryEvents(request, "com.bos.gitlab.triage.failed");
    expect(
      failures.filter((f) => f.summary.includes(`#${iid}`)),
      "a deliberate no-op is a SUCCESS (SC-007)",
    ).toHaveLength(0);

    await markRead(request, event!.id);
  } finally {
    await deleteGhostConversation(request, iid);
  }
});
