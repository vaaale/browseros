import { NextRequest, NextResponse } from "next/server";
import { abortHeadlessRun } from "@/lib/agent/subagents/run-registry";

export const dynamic = "force-dynamic";

// POST /api/subagents/:runId/abort — terminate an in-flight headless run and
// its family (ADR-11's cascade), over HTTP.
//
// The directory is `[id]` and not `[runId]` because Next refuses two different
// slug names on one dynamic segment level, and the sibling
// `/api/subagents/[id]` already owns it ("You cannot use different slug names
// for the same dynamic path", E337) — that is a whole-app build failure, not a
// per-route one. The URL and the param's meaning are unaffected: the segment
// here is a run id.
//
// Idempotent: a finished or unknown run is `{ aborted: false }`, not an error.
// Platform-generic — it knows nothing of any service, job store or agent.
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: runId } = await params;
  if (!runId) return NextResponse.json({ error: "runId is required" }, { status: 404 });
  const aborted = abortHeadlessRun(runId);
  return NextResponse.json({ aborted, runId });
}
