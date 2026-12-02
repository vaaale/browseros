import { NextRequest, NextResponse } from "next/server";
import { RunRequestError, startAssistantRun } from "@/lib/assistant/start-run";
import { ActiveRunError, runManager, type SurfaceAgentEntry } from "@/lib/assistant/run-manager";
import { AlternativesVersionError } from "@/lib/assistant/conversation-store";
import { getConversationMeta } from "@/lib/assistant/conversation-store";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import type { Attachment } from "@/lib/assistant/messages";
import { registerVoiceModeHook } from "@/lib/voice/voice-hook";
import { ensureDefaultPlugins } from "@/lib/plugins/settings";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";

// Register the voice-mode system-prompt hook once at module load time.
registerVoiceModeHook();

// Register the built-in plugins at module load time.
import "@/plugins/builtins";
import { readJsonBody } from "@/lib/http/json-body";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError, sameOwner } from "@/lib/assistant/conversation-access";
import { ownerOf } from "@/os/chats-dir";

// Ensure default plugins are active in config. Plugin loading and
// initialization now happens at boot in instrumentation.ts before the
// scheduler daemon starts.
async function initDefaultPlugins(): Promise<void> {
  try {
    await ensureDefaultPlugins();
  } catch (err) {
    logger().error("plugins.init", "default plugin initialization failed", undefined, {
      error: (err as Error).message,
    });
  }
}

// Module-level promise so the first POST handler waits for init.
const pluginsReady: Promise<void> = initDefaultPlugins();

// POST — start a run (the loop runs detached from this request).
//   { conversationId, agentId, message?, editOfMessageId?, surfaceTools?,
//     surfaceAgents?, attachments?, mode?, generation?, instruction?,
//     keepPartialOnStop? }
// `message` is optional HERE because whether one is needed is
// startAssistantRun's decision: Regenerate (a content-less editOfMessageId),
// Continue and a draft need none (059 FR-022 – FR-024).
// 409 when the conversation already has an active run (edit-resubmit instead
// auto-cancels it) or when editOfMessageId is not the last user message.
// `mode: "steer"` (049-chat-steering FR-002) is the one exception: it enqueues
// the message into the live run instead of 409-ing, and answers 200 with that
// run's id. There is deliberately no second endpoint — this stays the single
// send funnel, so the archived-conversation gate and validation below cover
// steering for free (ADR-1).
export async function POST(req: NextRequest) {
  await pluginsReady;
  try {
    const bodyResult = await readJsonBody<{
      conversationId?: string;
      agentId?: string;
      message?: string;
      editOfMessageId?: string;
      surfaceTools?: ToolDeclaration[];
      surfaceAgents?: SurfaceAgentEntry[];
      attachments?: Attachment[];
      mode?: string;
      generation?: unknown;
      instruction?: unknown;
      keepPartialOnStop?: unknown;
      speak?: unknown;
      /** 073: where the work happens — validated by startAssistantRun. */
      workContext?: unknown;
    } | null>(req);
    if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
    const body = bodyResult.body ?? {};
    const conversationId = body.conversationId?.trim();
    const agentId = body.agentId?.trim();
    // `undefined` when absent — NOT "". Whether a message is required is
    // `startAssistantRun`'s decision (Regenerate, Continue and a draft need
    // none), and an empty string would read as "a message was given".
    const message = typeof body.message === "string" ? body.message : undefined;
    const attachments = Array.isArray(body.attachments) ? body.attachments : undefined;
    if (!conversationId || !agentId) {
      return NextResponse.json({ error: "conversationId and agentId are required" }, { status: 400 });
    }

    // SHAPE checks only — what the value IS, never whether this request may
    // ask for it (that is RunRequestError's, in start-run.ts). A value of the
    // wrong type is refused BY NAME: a client that sent "true" for a boolean
    // must not have it read as either answer, and a typo'd generation must
    // not become an ordinary reply that appends a message the caller asked
    // not to have.
    if (body.generation !== undefined && body.generation !== "continue" && body.generation !== "draft") {
      return NextResponse.json({ error: `generation must be "continue" or "draft", not ${JSON.stringify(body.generation)}` }, { status: 400 });
    }
    if (body.speak !== undefined && typeof body.speak !== "boolean") {
      return NextResponse.json({ error: `speak must be true or false, not ${JSON.stringify(body.speak)}` }, { status: 400 });
    }
    if (body.keepPartialOnStop !== undefined && typeof body.keepPartialOnStop !== "boolean") {
      return NextResponse.json({ error: `keepPartialOnStop must be true or false, not ${JSON.stringify(body.keepPartialOnStop)}` }, { status: 400 });
    }
    if (body.instruction !== undefined && typeof body.instruction !== "string") {
      return NextResponse.json({ error: "instruction must be a string" }, { status: 400 });
    }
    // 059 FR-008: the OWNER may run in its own conversation; nobody else may.
    // 057 refused every app-owned id outright, for the owner too, because
    // nothing could verify ownership yet.
    try {
      assertCallerOwns(conversationId, callerFromRequest(req));
    } catch (err) {
      if (!(err instanceof ConversationNotYoursError)) throw err;
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    // 038-conversation-archive FR-009: an archived conversation is read-only.
    // This route is the single send funnel (textarea, Enter, edit-resubmit,
    // voice all converge on sendMessage → here), so this one server-side check
    // is the authoritative gate — the client's locked composer is UX only.
    const meta = await getConversationMeta(conversationId);
    if (meta?.archived === true) {
      return NextResponse.json(
        { error: "Conversation is archived and read-only — unarchive it to continue." },
        { status: 409 },
      );
    }
    const { run, steered, claimId, voice } = await startAssistantRun({
      conversationId,
      agentId,
      message,
      editOfMessageId: body.editOfMessageId?.trim() || undefined,
      ...(body.generation === "continue" || body.generation === "draft" ? { generation: body.generation } : {}),
      ...(typeof body.instruction === "string" ? { instruction: body.instruction } : {}),
      ...(body.keepPartialOnStop === true ? { keepPartialOnStop: true } : {}),
      ...(body.speak === true ? { speak: true } : {}),
      ...(body.workContext !== undefined ? { workContext: body.workContext } : {}),
      surfaceTools: Array.isArray(body.surfaceTools) ? body.surfaceTools : undefined,
      surfaceAgents: Array.isArray(body.surfaceAgents) ? body.surfaceAgents : undefined,
      attachments,
      // Anything other than the one known mode is ignored, not rejected: an
      // older client sending nothing must keep the default behaviour exactly.
      mode: body.mode === "steer" ? "steer" : undefined,
    });
    // 201 Created for a new run; 200 for a message folded into an existing one
    // (nothing was created). Both carry the runId the client attaches to.
    // `voice`: what the desktop speaks this run in (066 ADR-4) — the
    // conversation's, read once at the start; null with no claim.
    return NextResponse.json({ runId: run.id, steered, claimId, voice }, { status: steered ? 200 : 201 });
  } catch (e) {
    if (e instanceof ActiveRunError) {
      return NextResponse.json({ error: e.message, activeRunId: e.activeRunId }, { status: 409 });
    }
    // By CLASS, not by matching the text: a RunRequestError is the caller's
    // mistake and carries its own status; anything else is BOS's, and a 500.
    if (e instanceof RunRequestError) return NextResponse.json({ error: e.message }, { status: e.status });
    // A regenerate cannot keep the reply in a record a newer BOS wrote (064).
    if (e instanceof AlternativesVersionError) return NextResponse.json({ error: e.message }, { status: 409 });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// GET ?conversationId= — the conversation's active run, if any (reconnect path).
export async function GET(req: NextRequest) {
  await pluginsReady;
  const params = new URL(req.url).searchParams;

  // "Is anything running on this BRANCH?" — asked by the Supervisor before it
  // merges or discards one (053 FR-005e). Runs are keyed by conversation, and
  // the branch is a field ON the conversation, so this is the one place that can
  // answer it: the Supervisor can read conversation files but has no idea which
  // runs are live, and BOS has no idea a merge is being attempted.
  // "Which conversations are busy right now?" — the data behind the
  // conversation list's live running dot and the background-finish toast
  // (049 FR-012/FR-013). Runs are keyed by conversation inside the manager, so
  // this is a pure in-memory scan; the panel polls it and diffs.
  if (params.get("all") === "1") {
    // The desktop's list. An app-owned run is left out entirely (059 FR-011):
    // active-runs.ts polls and diffs this for the conversation list's running
    // dot and the "Background run finished" toast, and a private conversation
    // must not announce itself there — not even by id.
    const caller = callerFromRequest(req);
    const activeRuns = runManager()
      .listActive()
      .filter((r) => sameOwner(ownerOf(r.conversationId), caller))
      .map((r) => ({ runId: r.id, conversationId: r.conversationId, agentId: r.agentId, startedAt: r.startedAt }));
    return NextResponse.json({ activeRuns });
  }

  const branch = params.get("branch")?.trim();
  if (branch) {
    const { listConversationsOnBranch } = await import("@/lib/agent/conversations-server");
    let ids: string[];
    try {
      ids = await listConversationsOnBranch(branch);
    } catch (err) {
      // The Supervisor asks this before merging a branch: "could not tell"
      // must not come back as "no live runs".
      return NextResponse.json({ error: (err as Error).message }, { status: 500 });
    }
    const activeRuns = ids
      .map((id) => runManager().activeInThisProcess(id))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .map((r) => ({ runId: r.id, conversationId: r.conversationId, agentId: r.agentId }));
    return NextResponse.json({ activeRuns });
  }

  const conversationId = params.get("conversationId")?.trim();
  if (!conversationId) {
    return NextResponse.json({ error: "conversationId is required" }, { status: 400 });
  }
  // The reconnect probe, and the path a reopened app window adopts its live run
  // through (059 FR-013). 040's ADR-3 left it unscoped, reasoning that an app
  // cannot guess another app's conversation id; unguessability is not
  // authorization, and this was the last entry point where knowing an id was
  // enough (059 ADR-8).
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
  } catch (err) {
    if (!(err instanceof ConversationNotYoursError)) throw err;
    return NextResponse.json({ error: err.message }, { status: 403 });
  }
  const run = runManager().activeInThisProcess(conversationId);
  return NextResponse.json(
    run ? { runId: run.id, agentId: run.agentId, startedAt: run.startedAt, status: run.status } : { runId: null },
  );
}
