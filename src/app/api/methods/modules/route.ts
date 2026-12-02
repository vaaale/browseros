import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { registeredMethod } from "@/lib/specs/method/install";
import { moduleState, setModuleSelection } from "@/lib/specs/method/modules";

export const dynamic = "force-dynamic";

// A method's modules (075 FR-002/FR-004) — a thin delegate.
//   GET  ?pack=<id>                → { declared, selected }
//   POST { pack, modules: [ids], conversationId? } → the stored selection, reconciled at once —
//        installed runtimes refreshed on the conversation's branch (079: through the store's gate)

export async function GET(req: NextRequest) {
  const pack = req.nextUrl.searchParams.get("pack")?.trim();
  if (!pack) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  const { declared, selected } = await moduleState(pack);
  return NextResponse.json({ declared, selected });
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{ pack?: unknown; modules?: unknown; conversationId?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { pack, modules, conversationId } = parsed.body ?? {};
  if (typeof pack !== "string" || !pack.trim()) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (!Array.isArray(modules) || !modules.every((m) => typeof m === "string")) {
    return NextResponse.json({ error: "modules must be a list of module ids" }, { status: 400 });
  }
  if (!(await registeredMethod(pack.trim()))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  return NextResponse.json(await setModuleSelection(pack.trim(), modules as string[], await requestBranch(conversationId)));
}
