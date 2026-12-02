import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { assertReconcilableBranch, ReconcileRefused, startSpecReconciliation } from "@/lib/specs/reconcile/start";
import { readReconcileReport, readReconcileState } from "@/lib/specs/reconcile/store";

// Spec reconciliation (093) — a thin delegate over src/lib/specs/reconcile/.
//   POST { branch, force? }  start one: the Supervisor's notice when it builds a
//                            preview, or the version bar's Reconcile again
//                            (force). Base works out the repositories from the
//                            branch's scope; a caller's `repos` is refused.
//   GET  ?branch=            { state, report? } — state null when never run
// `branch` is a bos/* feature branch on both, or 400.

function refused(err: unknown): NextResponse {
  if (err instanceof ReconcileRefused) return NextResponse.json({ error: err.message }, { status: 400 });
  throw err;
}

export async function GET(req: NextRequest) {
  const branch = req.nextUrl.searchParams.get("branch")?.trim();
  if (!branch) return NextResponse.json({ error: "branch is required" }, { status: 400 });
  try {
    assertReconcilableBranch(branch);
  } catch (err) {
    return refused(err);
  }
  const state = await readReconcileState(branch);
  if (!state) return NextResponse.json({ state: null });
  const report = await readReconcileReport(branch);
  return NextResponse.json({ state, ...(report !== undefined ? { report } : {}) });
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{ branch?: unknown; repos?: unknown; force?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { branch, repos, force } = parsed.body ?? {};
  if (typeof branch !== "string" || !branch.trim()) return NextResponse.json({ error: "branch is required" }, { status: 400 });
  try {
    const state = await startSpecReconciliation({ branch, ...(repos !== undefined ? { repos } : {}), force: force === true });
    return NextResponse.json({ state });
  } catch (err) {
    return refused(err);
  }
}
