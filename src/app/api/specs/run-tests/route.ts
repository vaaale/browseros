import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { runFeatureTests } from "@/lib/specs/run-tests";
import { requestBranch } from "@/lib/specs/request-branch";

export const dynamic = "force-dynamic";

// POST /api/specs/run-tests { featurePath, conversationId? } -> { summary, ok, ... } | { error }
//
// Validation and dispatch only (AGENTS.md §1.3). Everything the run decides —
// which store, which tree, whether a branch is required — lives in
// `src/lib/specs/run-tests.ts`, where it is testable without a NextRequest.
//
// The branch is the CONVERSATION's active branch, resolved here (005 FR-012):
// the run writes its results onto it and runs against its preview, so a
// request must not be able to name another.

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<{ featurePath?: unknown; conversationId?: unknown }>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: { featurePath?: unknown; conversationId?: unknown } = bodyResult.body;
  const featurePath = String(body.featurePath ?? "").trim();
  try {
    const branch = await requestBranch(body.conversationId);
    const result = await runFeatureTests(featurePath, branch);
    const { status, ...rest } = result;
    return NextResponse.json(rest, status ? { status } : undefined);
  } catch (err) {
    // A damaged conversation, or a stored branch that fails validation —
    // getConversationActiveFeatureBranch refuses to read either as "none".
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
