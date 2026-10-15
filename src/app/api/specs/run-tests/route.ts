import { NextRequest, NextResponse } from "next/server";
import { runFeatureTests } from "@/lib/specs/run-tests";

export const dynamic = "force-dynamic";

// POST /api/specs/run-tests { featurePath, branch? } -> { summary, ok, ... } | { error }
//
// Validation and dispatch only (AGENTS.md §1.3). Everything the run decides —
// which store, which tree, whether a branch is required — lives in
// `src/lib/specs/run-tests.ts`, where it is testable without a NextRequest.

export async function POST(req: NextRequest) {
  let body: { featurePath?: unknown; branch?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400 });
  }
  const featurePath = String(body.featurePath ?? "").trim();
  const branch = typeof body.branch === "string" && body.branch.trim() ? body.branch.trim() : undefined;

  const result = await runFeatureTests(featurePath, branch);
  const { status, ...rest } = result;
  return NextResponse.json(rest, status ? { status } : undefined);
}
