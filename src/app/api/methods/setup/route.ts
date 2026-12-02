import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { registeredMethod } from "@/lib/specs/method/install";
import { getSetup, isSetupAnswers, saveSetup } from "@/lib/specs/method/setup";

export const dynamic = "force-dynamic";

// A method's setup (075 FR-006) — a thin delegate.
//   GET  ?pack=<id>[&conversationId=]                        → questions, answers, the homes it governs and their runtime state
//   POST { pack, answers: { team, user }, conversationId? }   → stored; installed runtimes refreshed on the conversation's branch
//   POST { pack, op: "install-runtime", store, project?, conversationId } → install into that home, through
//        the store's write gate (079)

export async function GET(req: NextRequest) {
  const pack = req.nextUrl.searchParams.get("pack")?.trim();
  if (!pack) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  return NextResponse.json(await getSetup(pack, await requestBranch(req.nextUrl.searchParams.get("conversationId"))));
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{ pack?: unknown; answers?: unknown; op?: unknown; store?: unknown; project?: unknown; conversationId?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { pack, answers, op, store, project, conversationId } = parsed.body ?? {};
  const branch = await requestBranch(conversationId);
  if (project !== undefined && (typeof project !== "string" || !project.trim())) return NextResponse.json({ error: "project, when given, must be a non-empty string" }, { status: 400 });
  if (typeof pack !== "string" || !pack.trim()) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (op === "install-runtime") {
    if (typeof store !== "string" || !store.trim()) return NextResponse.json({ error: "store is required" }, { status: 400 });
    const { installProjectRuntime } = await import("@/lib/specs/method/project-runtime");
    const out = await installProjectRuntime({ store: store.trim(), ...(project ? { project: (project as string).trim() } : {}) }, branch);
    return NextResponse.json(out, { status: out.blocked ? 409 : 200 });
  }
  if (op !== undefined) return NextResponse.json({ error: 'op must be "install-runtime" or absent' }, { status: 400 });
  if (!isSetupAnswers(answers)) return NextResponse.json({ error: "answers must be { team: {…}, user: {…} }" }, { status: 400 });
  if (!(await registeredMethod(pack.trim()))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  return NextResponse.json(await saveSetup(pack.trim(), answers, branch));
}
