import { NextRequest, NextResponse } from "next/server";
import { startAssistantRun } from "@/lib/assistant/start-run";
import { ActiveRunError, runManager, type SurfaceAgentEntry } from "@/lib/assistant/run-manager";
import { getConversationMeta } from "@/lib/assistant/conversation-store";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import type { Attachment } from "@/lib/assistant/messages";
import { registerVoiceModeHook } from "@/lib/voice/voice-hook";
import { ensureDefaultPlugins } from "@/lib/plugins/settings";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";

// Register the voice-mode system-prompt hook once at module load time.
registerVoiceModeHook();

// Register default plugins (compaction, memory) at module load time.
// The init modules register themselves with the plugin registry.
import "@/plugins/compaction/init";
import "@/plugins/memory/init";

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
//   { conversationId, agentId, message, editOfMessageId?, surfaceTools?,
//     surfaceAgents?, attachments?, mode? }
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
    const body = (await req.json().catch(() => ({}))) as {
      conversationId?: string;
      agentId?: string;
      message?: string;
      editOfMessageId?: string;
      surfaceTools?: ToolDeclaration[];
      surfaceAgents?: SurfaceAgentEntry[];
      attachments?: Attachment[];
      mode?: string;
    };
    const conversationId = body.conversationId?.trim();
    const agentId = body.agentId?.trim();
    const message = typeof body.message === "string" ? body.message : "";
    const attachments = Array.isArray(body.attachments) ? body.attachments : undefined;
    // A message is required UNLESS attachments are present (image-only turns ok).
    if (!conversationId || !agentId || (!message.trim() && !attachments?.length)) {
      return NextResponse.json({ error: "conversationId, agentId and message (or attachments) are required" }, { status: 400 });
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
    const { run, steered } = await startAssistantRun({
      conversationId,
      agentId,
      message,
      editOfMessageId: body.editOfMessageId?.trim() || undefined,
      surfaceTools: Array.isArray(body.surfaceTools) ? body.surfaceTools : undefined,
      surfaceAgents: Array.isArray(body.surfaceAgents) ? body.surfaceAgents : undefined,
      attachments,
      // Anything other than the one known mode is ignored, not rejected: an
      // older client sending nothing must keep the default behaviour exactly.
      mode: body.mode === "steer" ? "steer" : undefined,
    });
    // 201 Created for a new run; 200 for a message folded into an existing one
    // (nothing was created). Both carry the runId the client attaches to.
    return NextResponse.json({ runId: run.id, steered }, { status: steered ? 200 : 201 });
  } catch (e) {
    if (e instanceof ActiveRunError) {
      return NextResponse.json({ error: e.message, activeRunId: e.activeRunId }, { status: 409 });
    }
    const msg = (e as Error).message;
    const status = /not the last user message/.test(msg) ? 409 : 500;
    return NextResponse.json({ error: msg }, { status });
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
    const activeRuns = runManager()
      .listActive()
      .map((r) => ({ runId: r.id, conversationId: r.conversationId, agentId: r.agentId, startedAt: r.startedAt }));
    return NextResponse.json({ activeRuns });
  }

  const branch = params.get("branch")?.trim();
  if (branch) {
    const { listConversationsOnBranch } = await import("@/lib/agent/conversations-server");
    const ids = await listConversationsOnBranch(branch);
    const activeRuns = ids
      .map((id) => runManager().activeFor(id))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .map((r) => ({ runId: r.id, conversationId: r.conversationId, agentId: r.agentId }));
    return NextResponse.json({ activeRuns });
  }

  const conversationId = params.get("conversationId")?.trim();
  if (!conversationId) {
    return NextResponse.json({ error: "conversationId is required" }, { status: 400 });
  }
  const run = runManager().activeFor(conversationId);
  return NextResponse.json(
    run ? { runId: run.id, agentId: run.agentId, startedAt: run.startedAt, status: run.status } : { runId: null },
  );
}
