import { test, expect } from "@playwright/test";
import type { Agent, AgentRunResult, SubAgentEvent } from "@/lib/agent/subagents/types";
import type { EventRecord } from "@/lib/events/types";
import type { IntegrationState } from "../../../types";
import { APPROVED_RUN_TOOLS, TRIAGE_RUN_TOOLS } from "../triage/run-tools";
import {
  dispatchToAgent,
  buildTriageTask,
  buildResumeTask,
  taskForRecord,
  DEFAULT_TRIAGE_AGENT_ID,
  GITLAB_TRIAGE_FAILED_EVENT,
  _setTriageLayerForTests,
  type TriageLayer,
} from "../triage/dispatch";

// T015 — the regression guard for the v5 design blocker, plus the reason split
// that issue #31 forced.
//
// The reproduction, in one paragraph: the MCP gateway is IN-BAND. A missing or
// unreachable server does not throw out of `mcp_tool_call`; it comes back to
// the model as an `Error: …` tool-result STRING (src/lib/mcp/gateway.ts →
// tools/server/mcp.ts), and the agent loop's contract is that runs "never die
// of tools" (src/lib/assistant/agent-loop.ts). So `runSubAgent` RESOLVES with
// `{ endedReason: "completed", error: undefined }` for a run that reached
// GitLab exactly zero times. An implementation shaped like
//
//     try { await runSubAgent(...) } catch (e) { emitFailed(...) }
//
// therefore never fires, and FR-016/SC-007's promised
// `com.bos.gitlab.triage.failed` is never emitted — the user sees a silent
// no-op instead of "no GitLab MCP available".
//
// Every `runSubAgent` stub below RESOLVES. None of them throws.
//
// The SECOND thing these tests pin is that "the run never reached GitLab" is
// not ONE outcome but THREE, each with a different fix. The pre-split
// implementation reported `no_gitlab_mcp` — "the agent has no usable GitLab MCP
// server" — for all three, which for issue #31 (a 22-second run that produced
// no tool calls at all, because the agent's `mcp` allowlist was still `[]`)
// sent the operator debugging an MCP server that was perfectly fine. The three
// `no_output` / `mcp_not_attempted` / `mcp_rejected` tests below therefore FAIL
// on that implementation, by name.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/dispatch.test.ts

const ISSUE_RECORD: EventRecord = {
  id: "evt-1",
  type: "gitlab.issue.opened",
  source: { appId: "gitlab", name: "GitLab" },
  ts: 1_700_000_000_000,
  sequence: 1,
  summary: "issue #17 Crash when opening the punch-card reader",
  payload: {
    projectId: 42,
    projectPath: "acme/analytical-engine",
    iid: 17,
    title: "Crash when opening the punch-card reader",
    labels: ["Bug"],
    author: { name: "Ada Lovelace", username: "ada" },
    url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17",
    description: "Steps to reproduce: feed two cards at once.",
  },
};

/** R7 — the same issue, re-entered because a human commented on it. R8 added
 *  `issueLabels`: the GATE SIGNAL, so a consumer can see the issue is sitting
 *  at a human-waiting state. It says nothing about the comment's intent. */
const NOTE_RECORD: EventRecord = {
  id: "evt-2",
  type: "gitlab.issue.noted",
  source: { appId: "gitlab", name: "GitLab" },
  ts: 1_700_000_100_000,
  sequence: 2,
  summary: "comment on issue #17",
  payload: {
    projectId: 42,
    projectPath: "acme/analytical-engine",
    iid: 17,
    note: "It is a Model 5 reader, and it only happens with mixed-thickness cards.",
    author: { name: "Ada Lovelace", username: "ada" },
    issueLabels: ["Bug", "Spec Drafted"],
    url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17#note_555",
  },
};

const AGENT: Agent = {
  id: DEFAULT_TRIAGE_AGENT_ID,
  name: "Gitlab Issue Agent",
  description: "triage",
  type: "local",
  systemPrompt: "",
};

function stateWith(config: Record<string, unknown>): IntegrationState {
  return {
    connected: true,
    services: { webhooks: { enabled: true, config } },
    scopeOverrides: {},
  };
}

function cleanRun(over: Partial<AgentRunResult> = {}): AgentRunResult {
  return {
    agent: AGENT.name,
    type: "local",
    task: "",
    output: "done",
    steps: 2,
    toolCalls: [],
    runId: "headless-gitlab-issue-agent-1",
    endedReason: "completed",
    ...over,
  };
}

interface Harness {
  layer: TriageLayer;
  emitted: { type: string; payload: Record<string, unknown> }[];
  /** R8: the run OPTIONS are part of the contract now — which conversation the
   *  run is bound to, and whether `contentOnly` was passed at all. */
  runs: { agentId: string; task: string; conversationId?: string; optKeys: string[]; allowed: string[] }[];
  seeded: { conversationId: string; agentId: string; task: string }[];
}

/** Build a layer whose run emits `toolResults` through `onEvent` and then
 *  RESOLVES with `run` — exactly what the real runner does. */
function harness(input: {
  agent?: Agent;
  state?: IntegrationState;
  toolResults?: { name: string; ok: boolean; result?: string }[];
  run?: AgentRunResult;
}): Harness {
  const emitted: Harness["emitted"] = [];
  const runs: Harness["runs"] = [];
  const seeded: Harness["seeded"] = [];
  const layer: TriageLayer = {
    seedConversation: async (conversationId, agentId, task) => {
      seeded.push({ conversationId, agentId, task });
    },
    getAgent: async (id) => (input.agent && (input.agent.id === id || input.agent.name === id) ? input.agent : undefined),
    readState: async () => input.state ?? stateWith({}),
    emit: async (req) => {
      emitted.push({ type: req.type, payload: req.payload });
    },
    runSubAgent: async (agent, task, opts) => {
      runs.push({
        agentId: agent.id,
        task,
        conversationId: opts?.conversationId,
        // Recorded as KEYS, because "omitted" and "present but undefined" are
        // different facts here and only the key list tells them apart.
        optKeys: Object.keys(opts ?? {}),
        allowed: [...(opts?.toolPolicy?.allow ?? [])].sort(),
      });
      for (const tr of input.toolResults ?? []) {
        const event: SubAgentEvent = {
          type: "tool_result",
          name: tr.name,
          result: tr.result ?? (tr.ok ? "{}" : "Error: no MCP server named that is available to this agent"),
          ok: tr.ok,
        };
        opts?.onEvent?.(event);
      }
      return input.run ?? cleanRun();
    },
  };
  return { layer, emitted, runs, seeded };
}

test.afterEach(() => {
  _setTriageLayerForTests(null);
});

test.describe("gitlab triage dispatcher — post-run, outcome-based failure detection", () => {
  test("agent missing → agent_not_found, and no run is attempted", async () => {
    const h = harness({ agent: undefined, state: stateWith({ triageAgentId: "ghost-agent" }) });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.failure?.reason).toBe("agent_not_found");
    expect(outcome.dispatched).toBe(false);
    expect(h.runs).toHaveLength(0);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].type).toBe(GITLAB_TRIAGE_FAILED_EVENT);
    expect(h.emitted[0].payload).toMatchObject({
      reason: "agent_not_found",
      agentId: "ghost-agent",
      projectId: 42,
      iid: 17,
      url: ISSUE_RECORD.payload.url,
    });
  });

  test("run.error set → run_error, carrying the cause", async () => {
    const h = harness({
      agent: AGENT,
      run: cleanRun({ endedReason: "error", error: "provider refused: 401" }),
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.failure?.reason).toBe("run_error");
    expect(h.emitted[0].payload).toMatchObject({ reason: "run_error", cause: "provider refused: 401" });
  });

  test("endedReason 'error' with no error string is still run_error", async () => {
    const h = harness({ agent: AGENT, run: cleanRun({ endedReason: "error" }) });
    _setTriageLayerForTests(h.layer);
    expect((await dispatchToAgent(ISSUE_RECORD)).failure?.reason).toBe("run_error");
  });

  // ── The three ways a run fails to reach GitLab (issue #31) ───────────────
  //
  // All three used to be reported as `no_gitlab_mcp` with the cause "the run
  // finished without a single successful GitLab MCP call — the agent has no
  // usable GitLab MCP server". That sentence is an INFERENCE, and for two of
  // the three it is simply false: the run never tried. Each test below asserts
  // the reason by name, so all three fail on the collapsed implementation.

  test("a clean run that produced NO tool results at all → no_output, not a claim about MCP", async () => {
    const h = harness({ agent: AGENT, toolResults: [] });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.dispatched).toBe(true);
    expect(outcome.failure?.reason).toBe("no_output");
    expect(outcome.failure?.cause).toBe(
      "The agent run produced no tool calls — the run ended with no recorded activity",
    );
    // The bug this reason exists to kill: blaming a server the run never called.
    expect(outcome.failure?.cause).not.toMatch(/MCP/);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].type).toBe(GITLAB_TRIAGE_FAILED_EVENT);
    expect(h.emitted[0].payload).toMatchObject({ reason: "no_output", projectId: 42, iid: 17 });
  });

  test("tool calls that never included an mcp_tool_call → mcp_not_attempted, counting the calls that DID happen", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [
        { name: "skill_load", ok: true },
        { name: "mcp_server_list", ok: true, result: "[]" },
      ],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.failure?.reason).toBe("mcp_not_attempted");
    expect(outcome.failure?.cause).toBe(
      "The agent made 2 tool call(s) but never attempted a GitLab MCP call — check that a GitLab MCP" +
        " server is in the agent's mcp allowlist (Settings → Agents → gitlab-issue-agent)",
    );
    expect(h.emitted[0].payload).toMatchObject({ reason: "mcp_not_attempted" });
  });

  test("mcp_not_attempted names the agent the picker actually selected, not the default", async () => {
    const other: Agent = { ...AGENT, id: "my-own-agent", name: "My Own Agent" };
    const h = harness({
      agent: other,
      state: stateWith({ triageAgentId: "my-own-agent" }),
      toolResults: [{ name: "file_read", ok: true }],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.failure?.cause).toContain("The agent made 1 tool call(s)");
    expect(outcome.failure?.cause).toContain("Settings → Agents → my-own-agent");
  });

  test("mcp_tool_calls that ALL failed → mcp_rejected, carrying the FIRST failure's own error text", async () => {
    const h = harness({
      agent: AGENT,
      // What the real loop produces when the agent's GitLab MCP server rejects
      // it: the gateway's failure arrives as an in-band `Error: …` tool result
      // and the run still ends `completed` with `error: undefined`.
      toolResults: [
        { name: "mcp_server_list", ok: true, result: "[]" },
        {
          name: "mcp_tool_call",
          ok: false,
          result: 'Error: MCP error -32603: GitLab API error: 401 Unauthorized {"error":"invalid_token"}',
        },
        { name: "mcp_tool_call", ok: false, result: "Error: server not found" },
      ],
      run: cleanRun({ endedReason: "completed", error: undefined }),
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.dispatched).toBe(true);
    expect(outcome.failure?.reason).toBe("mcp_rejected");
    // The whole point of the reason split: the user reads what GitLab actually
    // said, not the dispatcher's guess about why.
    expect(outcome.failure?.cause).toContain("401 Unauthorized");
    expect(outcome.failure?.cause).toContain("invalid_token");
    expect(outcome.failure?.cause).not.toContain("server not found");
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].type).toBe(GITLAB_TRIAGE_FAILED_EVENT);
    expect(h.emitted[0].payload).toMatchObject({ reason: "mcp_rejected", projectId: 42, iid: 17 });
    expect(String(h.emitted[0].payload.cause)).toContain("401 Unauthorized");
  });

  test("a non-MCP tool succeeding does not count as reaching GitLab", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [
        { name: "skill_load", ok: true },
        { name: "mcp_tool_call", ok: false },
      ],
    });
    _setTriageLayerForTests(h.layer);
    expect((await dispatchToAgent(ISSUE_RECORD)).failure?.reason).toBe("mcp_rejected");
  });

  test("a tool_result whose payload is an in-band Error string counts as failed even when ok was not set", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [{ name: "mcp_tool_call", ok: true, result: "Error: server 'gitlab' is not configured" }],
    });
    _setTriageLayerForTests(h.layer);
    expect((await dispatchToAgent(ISSUE_RECORD)).failure?.reason).toBe("mcp_rejected");
  });

  test("a failed mcp_tool_call with an empty result still explains itself", async () => {
    const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: false, result: "   " }] });
    _setTriageLayerForTests(h.layer);
    const outcome = await dispatchToAgent(ISSUE_RECORD);
    expect(outcome.failure?.reason).toBe("mcp_rejected");
    expect(outcome.failure?.cause).toBe("the GitLab MCP call failed without an error message");
  });

  test("a wildly long MCP error is truncated rather than pasted whole into the event", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [{ name: "mcp_tool_call", ok: false, result: `Error: ${"x".repeat(5_000)}` }],
    });
    _setTriageLayerForTests(h.layer);
    const cause = (await dispatchToAgent(ISSUE_RECORD)).failure?.cause ?? "";
    expect(cause.length).toBeLessThanOrEqual(301);
    expect(cause.length).toBeGreaterThan(250);
    expect(cause.endsWith("…")).toBe(true);
  });

  test("≥1 successful mcp_tool_call → success; the dispatcher does not second-guess the run", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [
        { name: "mcp_tool_call", ok: false },
        { name: "mcp_tool_call", ok: true, result: '{"iid":17}' },
      ],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(ISSUE_RECORD);

    expect(outcome.failure).toBeUndefined();
    expect(h.emitted).toHaveLength(0);
  });

  // ── Agent selection (FR-017 / SC-008) ────────────────────────────────────

  test("with no picker set, the seeded Gitlab Issue Agent is used", async () => {
    const h = harness({ agent: AGENT, state: stateWith({}), toolResults: [{ name: "mcp_tool_call", ok: true }] });
    _setTriageLayerForTests(h.layer);
    await dispatchToAgent(ISSUE_RECORD);
    expect(h.runs[0].agentId).toBe(DEFAULT_TRIAGE_AGENT_ID);
  });

  test("the picker's triageAgentId selects the agent", async () => {
    const other: Agent = { ...AGENT, id: "my-own-agent", name: "My Own Agent" };
    const h = harness({
      agent: other,
      state: stateWith({ triageAgentId: "my-own-agent" }),
      toolResults: [{ name: "mcp_tool_call", ok: true }],
    });
    _setTriageLayerForTests(h.layer);
    await dispatchToAgent(ISSUE_RECORD);
    expect(h.runs[0].agentId).toBe("my-own-agent");
  });

  test("a blank picker value falls back to the default rather than looking up \"\"", async () => {
    const h = harness({
      agent: AGENT,
      state: stateWith({ triageAgentId: "   " }),
      toolResults: [{ name: "mcp_tool_call", ok: true }],
    });
    _setTriageLayerForTests(h.layer);
    await dispatchToAgent(ISSUE_RECORD);
    expect(h.runs[0].agentId).toBe(DEFAULT_TRIAGE_AGENT_ID);
  });

  // ── The task (contract §2) ───────────────────────────────────────────────

  test("the task names the skill, carries the entry context, and restates the Q2 boundary", () => {
    const task = buildTriageTask(ISSUE_RECORD.payload);
    expect(task).toContain("gitlab-issue-triage");
    expect(task).toContain("#42");
    expect(task).toContain("acme/analytical-engine");
    expect(task).toContain("#17");
    expect(task).toContain("Crash when opening the punch-card reader");
    expect(task).toContain("Bug");
    expect(task).toContain("@ada");
    expect(task).toContain(ISSUE_RECORD.payload.url as string);
    expect(task).toContain("Steps to reproduce");
    expect(task).toMatch(/never close the issue or open a merge request/i);
    expect(task).toContain("Needs Review");
  });

  // ── R7: comment-driven re-entry ──────────────────────────────────────────

  test("a noted record builds the RESUME task, carrying the note and its author", () => {
    const task = taskForRecord(NOTE_RECORD);
    expect(task).toBe(buildResumeTask(NOTE_RECORD.payload));
    expect(task).toContain("A human commented on GitLab issue #17");
    expect(task).toContain("#42");
    expect(task).toContain(NOTE_RECORD.payload.url as string);
    expect(task).toContain("@ada");
    expect(task).toContain("It is a Model 5 reader");
    expect(task).toContain("gitlab-issue-triage");
    // The three things that make the loop terminate and stay in bounds.
    expect(task).toMatch(/Determine your OWN GitLab identity/i);
    expect(task).toMatch(/do NOTHING/);
    expect(task).toMatch(/never close the issue or open a merge request/i);
    // …and it must NOT be the fresh task, which would restart the pipeline.
    expect(task).not.toContain("A new GitLab issue was opened");
  });

  test("an opened record still builds the FRESH task", () => {
    expect(taskForRecord(ISSUE_RECORD)).toBe(buildTriageTask(ISSUE_RECORD.payload));
  });

  test("an unknown gitlab.issue.* subtype builds no task at all", () => {
    // The handler subscribes to the PREFIX now, so a type this dispatcher has
    // no task shape for must not be guessed at — silently running the fresh
    // pipeline on, say, `gitlab.issue.closed` would restart a finished issue.
    expect(taskForRecord({ ...ISSUE_RECORD, type: "gitlab.issue.closed" })).toBeUndefined();
  });

  test("an unknown type is not dispatched, and is not reported as a triage failure", async () => {
    const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: true }] });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent({ ...ISSUE_RECORD, type: "gitlab.issue.closed" });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.failure).toBeUndefined();
    expect(h.runs).toHaveLength(0);
    // Nothing went wrong — there is simply nothing this handler does with it.
    expect(h.emitted).toHaveLength(0);
  });

  test("a resume run is dispatched to the same configured agent as a fresh one", async () => {
    const other: Agent = { ...AGENT, id: "my-own-agent", name: "My Own Agent" };
    const h = harness({
      agent: other,
      state: stateWith({ triageAgentId: "my-own-agent" }),
      toolResults: [{ name: "mcp_tool_call", ok: true, result: '{"iid":17}' }],
    });
    _setTriageLayerForTests(h.layer);

    await dispatchToAgent(NOTE_RECORD);

    expect(h.runs).toHaveLength(1);
    expect(h.runs[0].agentId).toBe("my-own-agent");
    expect(h.runs[0].task).toContain("A human commented on GitLab issue #17");
  });

  // THE cost of R7, and the one that must not be mistaken for a failure.
  //
  // Every comment the agent posts comes back as a `gitlab.issue.noted` event —
  // that is unavoidable, because the receiver cannot tell the agent's note from
  // a human's. The agent recognizes its own and no-ops. That no-op run READS
  // GitLab (the issue, its notes, its own identity) and writes nothing, so it
  // produces SUCCESSFUL `mcp_tool_call`s and lands on the success path. If the
  // dispatcher treated "posted nothing" as a failure, every single agent
  // comment would raise a spurious `com.bos.gitlab.triage.failed`.
  test("a no-op resume — the agent reads, recognizes its own note, and posts nothing — is a SUCCESS", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [
        { name: "mcp_tool_call", ok: true, result: '{"username":"bos-bot"}' }, // whoami
        { name: "mcp_tool_call", ok: true, result: '{"iid":17,"labels":["Bug","Needs Review"]}' }, // the issue
        { name: "mcp_tool_call", ok: true, result: '[{"author":{"username":"bos-bot"}}]' }, // its notes
      ],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(NOTE_RECORD);

    expect(outcome.dispatched).toBe(true);
    expect(outcome.failure, "a deliberate no-op is not a failure").toBeUndefined();
    expect(h.emitted, "and it must not raise a triage-failed event").toHaveLength(0);
  });

  test("a resume whose every GitLab call failed is still mcp_rejected", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [{ name: "mcp_tool_call", ok: false, result: "Error: MCP error -32603: 401 Unauthorized" }],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(NOTE_RECORD);

    expect(outcome.failure?.reason).toBe("mcp_rejected");
    expect(outcome.failure?.cause).toContain("401 Unauthorized");
    expect(h.emitted[0].payload).toMatchObject({ reason: "mcp_rejected", projectId: 42, iid: 17 });
  });

  test("a resume that produced nothing at all is still no_output", async () => {
    const h = harness({ agent: AGENT, toolResults: [] });
    _setTriageLayerForTests(h.layer);
    expect((await dispatchToAgent(NOTE_RECORD)).failure?.reason).toBe("no_output");
  });
  // ══════════════════════════════════════════════════════════════════════════
  // R8 (T035) — the noted run is CONVERSATION-BOUND; the opened run is not
  // ══════════════════════════════════════════════════════════════════════════
  //
  // These two runs differ in exactly two options, and both differences are
  // load-bearing:
  //
  //   `conversationId` — a genuinely headless run has none, and a branch bound
  //   by `gitlab_start_feature` would have nowhere to bind to. The ghost
  //   conversation is what gives the mid-run bind (ADR-14) somewhere to live.
  //
  //   `contentOnly` — inert for the agent's own `local` run, but NOT inert for
  //   the nested Developer: `dev_delegate` → `runClaudeAgent` takes the
  //   standalone-content path under `contentOnly: true` and REFUSES a bos-core
  //   source edit. Approval-2 does real dev work, so the flag must not be
  //   there at all. Passing `contentOnly: false` would be equally wrong-headed
  //   as a fix — the point is that this path does not express an opinion.

  test("a noted run seeds the per-issue ghost conversation and runs BOUND to it", async () => {
    const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: true, result: "{}" }] });
    _setTriageLayerForTests(h.layer);

    await dispatchToAgent(NOTE_RECORD);

    // Seeded before the run — `setConversationActiveFeatureBranch` patches an
    // EXISTING file and silently no-ops on a missing one, so a tool call that
    // beat the seed would report a branch nothing was bound to.
    expect(h.seeded).toHaveLength(1);
    expect(h.seeded[0].conversationId, "stable, derived from the issue").toBe("c-gitlab-issue-42-17");
    expect(h.seeded[0].agentId).toBe(DEFAULT_TRIAGE_AGENT_ID);
    expect(h.seeded[0].task).toBe(h.runs[0].task);

    expect(h.runs[0].conversationId).toBe("c-gitlab-issue-42-17");
    expect(h.runs[0].optKeys, "contentOnly is OMITTED on the noted path").not.toContain("contentOnly");
  });

  // 071 FR-050 — which repository an approval's branch belongs to is decided
  // server-side from the ISSUE's project, never taken from the agent. The
  // dispatcher is the one party that has it (the webhook's
  // `project.path_with_namespace` and the issue URL's host), so it writes them
  // onto the conversation `gitlab_start_feature` will read. Driven through the
  // REAL seeding, into a real conversation file.
  test("a noted run records the issue's host and project on the conversation it seeds", async () => {
    const { useTestDataDir } = await import("../../../../../../tests/services/_test-env");
    const env = useTestDataDir("gitlab-dispatch-origin");
    try {
      const { seedPipelineConversation } = await import("../triage/pipeline");
      const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: true, result: "{}" }] });
      _setTriageLayerForTests({ ...h.layer, seedConversation: seedPipelineConversation });

      await dispatchToAgent(NOTE_RECORD);

      const { getConversationMeta } = await import("@/lib/assistant/conversation-store");
      expect((await getConversationMeta("c-gitlab-issue-42-17"))?.gitlabIssue).toEqual({
        host: "gitlab.example.com",
        projectPath: "acme/analytical-engine",
      });
    } finally {
      await env.cleanup();
    }
  });

  test("the ghost conversation is the SAME across every note on one issue", async () => {
    const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: true, result: "{}" }] });
    _setTriageLayerForTests(h.layer);

    await dispatchToAgent(NOTE_RECORD);
    await dispatchToAgent({ ...NOTE_RECORD, id: "evt-3", payload: { ...NOTE_RECORD.payload, note: "and again" } });

    // Approval-1 binds a branch on this conversation; approval-2 arrives days
    // later and must land on the same one, or it allocates a second feature
    // number for one issue.
    expect(h.seeded.map((s) => s.conversationId)).toEqual(["c-gitlab-issue-42-17", "c-gitlab-issue-42-17"]);
    expect(h.runs.map((r) => r.conversationId)).toEqual(["c-gitlab-issue-42-17", "c-gitlab-issue-42-17"]);
  });

  test("the OPENED run is unchanged — headless, contentOnly, no conversation", async () => {
    const h = harness({ agent: AGENT, toolResults: [{ name: "mcp_tool_call", ok: true, result: "{}" }] });
    _setTriageLayerForTests(h.layer);

    await dispatchToAgent(ISSUE_RECORD);

    expect(h.seeded, "a fresh classify has no branch-gated write, so it needs no conversation").toHaveLength(0);
    expect(h.runs[0].conversationId).toBeUndefined();
    expect(h.runs[0].optKeys).toContain("contentOnly");
  });

  // ── The resume task's R8 clauses ─────────────────────────────────────────

  test("the resume task names the approval references, the tool, and the boundary — but NO branch", () => {
    const task = buildResumeTask(NOTE_RECORD.payload);

    // Where the depth lives. The task carries the entry context; the skill
    // carries the procedure.
    expect(task).toContain("references/approve-spec.md");
    expect(task).toContain("references/approve-design.md");

    // The branch instruction names the TOOL, never a name.
    expect(task).toContain("gitlab_start_feature");
    expect(task).toMatch(/do NOT create a branch/i);

    // FR-031 — the produced artifacts go back onto the issue.
    expect(task).toMatch(/attach|post the produced artifacts/i);

    // FR-028 — the widened gate did not widen the boundary.
    expect(task).toMatch(/never promote or merge/i);
    expect(task).toMatch(/never close the issue or open a merge request/i);

    // The dispatcher decides WHETHER a comment approves (approval.ts — the
    // author and the `/approve` command), but never which BRANCH: a name here
    // would bypass `gitlab_start_feature`, the one place that numbers and
    // binds an issue's branch.
    expect(task, "the dispatcher never pre-computes a branch").not.toMatch(/bos\/\d{3}-/);
    expect(task).not.toMatch(/\bbos\/[a-z0-9-]+/);

    // R7's clauses are untouched — the no-op branch is still what terminates
    // the chain, and R8 must not have softened it.
    expect(task).toMatch(/Determine your OWN GitLab identity/i);
    expect(task).toMatch(/do NOTHING/);
    expect(task).toMatch(/Post exactly one reply/i);
  });

  test("the resume task carries the issue's current labels as the gate signal", () => {
    const task = buildResumeTask(NOTE_RECORD.payload);
    expect(task).toContain("Spec Drafted");
  });

  test("an issue with no labels still produces a usable resume task", () => {
    const task = buildResumeTask({ ...NOTE_RECORD.payload, issueLabels: undefined });
    expect(task).toContain("A human commented on GitLab issue #17");
    expect(task).toContain("gitlab_start_feature");
  });

  // R6/R7's contract, re-asserted with R8's wiring in place: the commonest
  // resume writes nothing, and must stay a SUCCESS. R8 adds a second thing
  // that must not happen on a no-op — no branch may be allocated, because the
  // agent never judged an approval.
  test("a no-op resume at a GATE is still a success, and allocates no branch", async () => {
    const h = harness({
      agent: AGENT,
      toolResults: [
        { name: "mcp_tool_call", ok: true, result: '{"username":"bos-bot"}' },
        { name: "mcp_tool_call", ok: true, result: '{"iid":17,"labels":["Bug","Spec Drafted"]}' },
        { name: "mcp_tool_call", ok: true, result: '[{"author":{"username":"bos-bot"}}]' },
      ],
    });
    _setTriageLayerForTests(h.layer);

    const outcome = await dispatchToAgent(NOTE_RECORD);

    expect(outcome.dispatched).toBe(true);
    expect(outcome.failure, "a deliberate no-op is not a failure").toBeUndefined();
    expect(h.emitted).toHaveLength(0);
    // The ghost conversation IS seeded (the dispatcher cannot know the run
    // will be a no-op) — but nothing bound a branch to it, because
    // `gitlab_start_feature` was never called. A ghost conversation costs a
    // file; a burnt feature number costs a name nobody can reuse.
    expect(h.seeded).toHaveLength(1);
    expect(h.runs[0].task).not.toMatch(/\bbos\/[a-z0-9-]+/);
  });

  // Every run is bounded by the tool ceiling the dispatcher computes, and only
  // an Approver's `/approve` widens it (tests/integrations/
  // gitlab-triage-approval.test.ts drives the same through the real runner).
  test("every run gets a tool ceiling; only an Approver's /approve widens it", async () => {
    const approvers = stateWith({ approvers: ["ada"] });
    const runOf = async (record: EventRecord) => {
      const h = harness({ agent: AGENT, state: approvers, toolResults: [{ name: "mcp_tool_call", ok: true }] });
      _setTriageLayerForTests(h.layer);
      await dispatchToAgent(record);
      return h.runs[0].allowed;
    };
    const triage = [...TRIAGE_RUN_TOOLS].sort();
    expect(await runOf(ISSUE_RECORD)).toEqual(triage);
    expect(await runOf(NOTE_RECORD), "a comment that is not the command").toEqual(triage);
    expect(await runOf({ ...NOTE_RECORD, payload: { ...NOTE_RECORD.payload, note: "/approve", author: { name: "Eve", username: "eve" } } }), "a stranger's command").toEqual(triage);
    expect(await runOf({ ...NOTE_RECORD, payload: { ...NOTE_RECORD.payload, note: "/approve" } }), "the Approver's command").toEqual([...APPROVED_RUN_TOOLS].sort());
  });
});
