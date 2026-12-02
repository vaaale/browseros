import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { getAgent, refuseItemAgent } from "@/lib/agent/subagents/store";
import { runSubAgent } from "@/lib/agent/subagents/runner";
import { abortHeadlessRun } from "@/lib/agent/subagents/run-registry";
import { ephemeralAgentFrom } from "@/lib/agent/subagents/ephemeral-spec";
import type { Agent } from "@/lib/agent/subagents/types";
import { withLogContext, logger } from "@/lib/logging";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";

export const dynamic = "force-dynamic";

// Streams the sub-agent run as NDJSON: one {type:"tool"} line per tool call as
// it happens, enriched {type:"tool_result"} / {type:"reasoning_delta"} /
// {type:"text_delta"} / {type:"final_text"} lines (ADR-13 + FR-072, local
// headless runs only), then a final
// {type:"done", result, text} | {type:"error"} line (text = the agent's final
// response text). This lets the chat show the sub-agent's events live instead
// of all at once when it finishes, and lets a consuming service log the full
// agent-execution stream.
export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<Record<string, unknown>>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: Record<string, unknown> = bodyResult.body;
  const task = String(body.task ?? "");
  if (!task) return NextResponse.json({ error: "task is required" }, { status: 400 });

  let def: Agent | undefined = ephemeralAgentFrom(body.ephemeral);
  if (!def && body.agent) {
    def = await getAgent(String(body.agent));
  }

  if (!def) {
    return NextResponse.json({ error: `No sub-agent "${body.agent}" and no ephemeral spec provided` }, { status: 404 });
  }
  const agent = def;
  // 057 FR-016 / S9: an item's agent is refused HERE, before the stream opens —
  // runSubAgent's own check runs inside it, after the 200, where the refusal
  // could only arrive as an error line.
  const refusal = await refuseItemAgent(agent, "delegate");
  if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });
  const conversationId =
    typeof body.conversationId === "string"
      ? body.conversationId
      : typeof body.threadId === "string"
        ? body.threadId
        : undefined;
  // Refused before the stream opens, so the caller gets a real 403 rather than
  // a 200 followed by an error line (057 FR-008a; 059 FR-008 makes it an owner
  // check rather than a blanket refusal).
  if (conversationId) {
    try {
      assertCallerOwns(conversationId, callerFromRequest(req));
    } catch (err) {
      if (!(err instanceof ConversationNotYoursError)) throw err;
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
  }
  // The branch is the conversation's, resolved here — never one the request
  // names (005 FR-012, 038 FR-014): a named branch let any caller start a
  // Developer run on any branch. Refused rather than ignored, so a caller that
  // relied on it learns where the branch comes from.
  if (body.featureBranch !== undefined) {
    return NextResponse.json(
      { error: "featureBranch is not accepted: a delegation runs on its conversation's active feature branch — pass conversationId." },
      { status: 400 },
    );
  }
  let featureBranch: string | undefined;
  try {
    featureBranch = await requestBranch(conversationId);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  if (agent.type === "claude" && body.contentOnly !== true && !featureBranch) {
    return NextResponse.json(
      {
        error:
          "Developer harness requires an active feature branch. Call the requestFeatureBranch action to set one up (it prompts the user for a name), then retry the delegation.",
      },
      { status: 400 },
    );
  }

  // Correlate this delegation (and any Supervisor build it triggers) to the
  // originating browser session — see specs/017-central-logging.
  const sessionId = req.headers.get("x-bos-session") || undefined;

  // FR-084: when the caller goes away — it cancels the response stream, or its
  // request is aborted — the run is aborted through the platform abort. Without
  // this the sub-agent ran on to the end after a workflow was cancelled, timed
  // out or restarted. The run id is only known once `run_started` arrives, so a
  // caller that leaves before then is remembered and the run aborted on arrival.
  let runId: string | undefined;
  let callerGone = false;
  const callerLeft = (how: string) => {
    if (callerGone) return;
    callerGone = true;
    logger().info("subagents.delegate", `caller ${how} — aborting ${agent.name}`, { agent: agent.id, ...(runId ? { runId } : {}) });
    if (runId) abortHeadlessRun(runId);
  };
  req.signal.addEventListener("abort", () => callerLeft("aborted its request"), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      // A cancelled stream's controller throws on enqueue/close; once the caller
      // has gone there is no one to write to, so the run's remaining events and
      // its terminal line are not written.
      const emit = (obj: unknown) => {
        if (!callerGone) controller.enqueue(enc.encode(JSON.stringify(obj) + "\n"));
      };
      return withLogContext({ sessionId }, async () => {
      try {
        logger().info("subagents.delegate", `delegate \u2192 ${agent.name}`, { agent: agent.id, interactive: body.interactive === true });
        const result = await runSubAgent(agent, task, {
          // ADR-13 (Workflow Manager service-tools): preserve the legacy
          // per-tool-call NDJSON line ({type:"tool", tool, input}) for backward
          // compat; forward the enriched events (tool_result / reasoning_delta /
          // final_text) verbatim — they carry their own `type` + fields, so a
          // consuming service can log the full agent-execution stream without
          // round-trip reconstruction.
          onEvent: (ev) => {
            if ("type" in ev && ev.type === "run_started") {
              runId = ev.runId;
              if (callerGone) abortHeadlessRun(ev.runId);
            }
            if ("type" in ev) emit(ev);
            else emit({ type: "tool", tool: ev.tool, input: ev.input });
          },
          contentOnly: body.contentOnly === true,
          // Resolved server-side; not exposed in the assistant tool schema.
          featureBranch,
          interactive: body.interactive === true,
          // The sub-agent's tools resolve the active feature branch from this;
          // omitting it made every branch-gated spec write fail as if no
          // branch were set, even when the caller had one.
          conversationId,
        });
         // ADR-13: the terminal line also carries the agent's final response
         // text (result.output) as `text` — additive; existing consumers that
         // read only `result` are unaffected.
         emit({ type: "done", result, text: result.output });
        logger().info("subagents.delegate", `delegate done: ${agent.name}`, { steps: result.steps, ...(result.error ? { error: result.error } : {}) });
      } catch (err) {
        emit({ type: "error", error: (err as Error).message });
        logger().error("subagents.delegate", `delegate failed: ${agent.name}`, err);
      }
      await logger().flush();
      if (!callerGone) controller.close();
      });
    },
    cancel() {
      callerLeft("cancelled the stream");
    },
  });

  return new NextResponse(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
