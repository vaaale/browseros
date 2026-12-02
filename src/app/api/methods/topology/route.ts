import { NextRequest, NextResponse } from "next/server";
import { registeredMethod } from "@/lib/specs/method/install";
import { requestBranch } from "@/lib/specs/request-branch";
import { getMethodTopology, MethodInsideError, MethodProjectError, UnknownWorkflowError } from "@/lib/specs/method/inside";

export const dynamic = "force-dynamic";

// Inside one of a method's workflows (077 FR-002) — a thin delegate.
//   GET ?pack=<id>&skill=<workflow>[&store=<store>[&project=<id>]][&conversationId=] → { topology } — null when the
//       method's source draws none; with a store, that project's values.
//   400 bad request or unusable store · 404 unknown method or workflow ·
//   502 the pack answered something BOS cannot draw.

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const pack = q.get("pack")?.trim();
  const skill = q.get("skill")?.trim();
  const store = q.get("store")?.trim() || undefined;
  const project = q.get("project")?.trim() || undefined;
  const conversationId = q.get("conversationId");
  if (project && !store) return NextResponse.json({ error: "project needs its store" }, { status: 400 });
  const home = store ? { store, ...(project ? { project } : {}) } : undefined;
  if (!pack || !skill) return NextResponse.json({ error: "pack and skill are required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    return NextResponse.json({ topology: await getMethodTopology(pack, skill, home, await requestBranch(conversationId)) });
  } catch (err) {
    if (err instanceof MethodProjectError) return NextResponse.json({ error: err.message }, { status: 400 });
    if (err instanceof UnknownWorkflowError) return NextResponse.json({ error: err.message }, { status: 404 });
    if (err instanceof MethodInsideError) return NextResponse.json({ error: err.message }, { status: 502 });
    throw err;
  }
}
