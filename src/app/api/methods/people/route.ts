import { NextRequest, NextResponse } from "next/server";
import { registeredMethod } from "@/lib/specs/method/install";
import { requestBranch } from "@/lib/specs/request-branch";
import { getMethodPeople, MethodInsideError, MethodProjectError } from "@/lib/specs/method/inside";

export const dynamic = "force-dynamic";

// A method's people — its personas and what each runs (077 FR-002), a thin delegate.
//   GET ?pack=<id>[&store=<store>[&project=<id>]][&conversationId=] → { people } — null when the method's source has none.

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const pack = q.get("pack")?.trim();
  const store = q.get("store")?.trim() || undefined;
  const project = q.get("project")?.trim() || undefined;
  const conversationId = q.get("conversationId");
  if (project && !store) return NextResponse.json({ error: "project needs its store" }, { status: 400 });
  const home = store ? { store, ...(project ? { project } : {}) } : undefined;
  if (!pack) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    return NextResponse.json({ people: await getMethodPeople(pack, home, await requestBranch(conversationId)) });
  } catch (err) {
    if (err instanceof MethodProjectError) return NextResponse.json({ error: err.message }, { status: 400 });
    if (err instanceof MethodInsideError) return NextResponse.json({ error: err.message }, { status: 502 });
    throw err;
  }
}
