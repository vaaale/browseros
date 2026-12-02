import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { registeredMethod } from "@/lib/specs/method/install";
import { isCustomiseEdit } from "@/lib/specs/method/types";
import {
  customiseWorkflow,
  CustomiseRefusedError,
  MethodInsideError,
  MethodProjectError,
  NotCustomisableError,
} from "@/lib/specs/method/inside";

export const dynamic = "force-dynamic";

// Customise one of a method's workflows (078 FR-002) — a thin delegate.
//   POST { pack, store, project?, conversationId, skill, scope: "project" | "user", edit, dryRun? }
//     → { file, before, after, notes?, topology }
//   400 bad request or unusable store · 404 unknown method, or one that cannot
//   be customised · 409 the method refused the edit, with why · 502 malformed answer.

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<Record<string, unknown>>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { pack, store, project, conversationId, skill, scope, edit, dryRun } = parsed.body ?? {};
  if (project !== undefined && (typeof project !== "string" || !project.trim())) return NextResponse.json({ error: "project, when given, must be a non-empty string" }, { status: 400 });
  if (typeof pack !== "string" || !pack.trim() || typeof skill !== "string" || !skill.trim()) {
    return NextResponse.json({ error: "pack and skill are required" }, { status: 400 });
  }
  if (scope !== "project" && scope !== "user") return NextResponse.json({ error: 'scope must be "project" or "user"' }, { status: 400 });
  if (!isCustomiseEdit(edit)) return NextResponse.json({ error: "edit is not a change this endpoint knows" }, { status: 400 });
  if (dryRun !== undefined && typeof dryRun !== "boolean") return NextResponse.json({ error: "dryRun must be true or false" }, { status: 400 });
  if (!(await registeredMethod(pack.trim()))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    const branch = await requestBranch(conversationId);
    return NextResponse.json(
      await customiseWorkflow(pack.trim(), {
        store: typeof store === "string" ? store.trim() : "",
        ...(typeof project === "string" ? { project: project.trim() } : {}),
        ...(branch ? { branch } : {}),
        skill: skill.trim(),
        scope,
        edit,
        dryRun: dryRun === true,
      }),
    );
  } catch (err) {
    if (err instanceof MethodProjectError) return NextResponse.json({ error: err.message }, { status: 400 });
    if (err instanceof NotCustomisableError) return NextResponse.json({ error: err.message }, { status: 404 });
    if (err instanceof CustomiseRefusedError) return NextResponse.json({ error: err.message }, { status: 409 });
    if (err instanceof MethodInsideError) return NextResponse.json({ error: err.message }, { status: 502 });
    throw err;
  }
}
