import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { releaseOp, releaseStatus, RELEASE_OPS, UnknownMethodError, type ReleaseOp } from "@/lib/specs/method/releases";

export const dynamic = "force-dynamic";

// A method pack's upstream releases (074 FR-007) — a thin delegate over
// src/lib/specs/method/releases.ts, which `methods_update` calls too.
//   GET  ?pack=<id>                      → its status
//   POST { pack, op, version?, conversationId? } → check | stage | activate | rollback | discard;
//        activate refreshes installed runtimes on the conversation's branch, resolved here

export async function GET(req: NextRequest) {
  const pack = req.nextUrl.searchParams.get("pack")?.trim();
  if (!pack) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  try {
    return NextResponse.json(await releaseStatus(pack));
  } catch (err) {
    if (err instanceof UnknownMethodError) return NextResponse.json({ error: err.message }, { status: 404 });
    throw err;
  }
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{ pack?: unknown; op?: unknown; version?: unknown; conversationId?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { pack, op, version, conversationId } = parsed.body ?? {};
  if (typeof pack !== "string" || !pack.trim()) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (typeof op !== "string" || !(RELEASE_OPS as readonly string[]).includes(op)) {
    return NextResponse.json({ error: `op must be one of: ${RELEASE_OPS.join(", ")}` }, { status: 400 });
  }
  if (version !== undefined && typeof version !== "string") return NextResponse.json({ error: "version must be a string" }, { status: 400 });
  try {
    return NextResponse.json(await releaseOp(pack.trim(), op as ReleaseOp, version, await requestBranch(conversationId)));
  } catch (err) {
    if (err instanceof UnknownMethodError) return NextResponse.json({ error: err.message }, { status: 404 });
    // A refused operation (no source, not staged, does not validate, nothing
    // to roll back to) is the caller's to see, named — not a 500.
    return NextResponse.json({ error: (err as Error).message }, { status: 409 });
  }
}
