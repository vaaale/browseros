import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { requestBranch } from "@/lib/specs/request-branch";
import { registeredMethod } from "@/lib/specs/method/install";
import { isWorkflowOp } from "@/lib/specs/method/authoring";
import { MethodInsideError, MethodProjectError } from "@/lib/specs/method/inside";
import {
  changeHomeWorkflow,
  HomeWorkflowRefusedError,
  listHomeWorkflows,
  NoHomeWorkflowsError,
  type HomeWorkflowAction,
} from "@/lib/specs/method/home-workflows";

export const dynamic = "force-dynamic";

// A method's workflows that live in a project (085) — a thin delegate.
//   GET  ?pack&store&project?&conversationId?            → { label, workflows }
//   POST { pack, store, project?, conversationId, action, dryRun? } → { files, notes? }
//     action: { kind: "fork", from, name } | { kind: "select", name } | { kind: "edit", name, op }
//   400 bad request or unusable store · 404 unknown method, or one without
//   project workflows · 409 the method refused, with why · 502 malformed answer.

const str = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function failure(err: unknown): NextResponse {
  if (err instanceof MethodProjectError) return NextResponse.json({ error: err.message }, { status: 400 });
  if (err instanceof NoHomeWorkflowsError) return NextResponse.json({ error: err.message }, { status: 404 });
  if (err instanceof HomeWorkflowRefusedError) return NextResponse.json({ error: err.message }, { status: 409 });
  if (err instanceof MethodInsideError) return NextResponse.json({ error: err.message }, { status: 502 });
  throw err;
}

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const pack = q.get("pack")?.trim();
  const store = q.get("store")?.trim();
  const project = q.get("project")?.trim();
  if (!pack || !store) return NextResponse.json({ error: "pack and store are required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    return NextResponse.json(await listHomeWorkflows(pack, { store, ...(project ? { project } : {}) }, await requestBranch(q.get("conversationId"))));
  } catch (err) {
    return failure(err);
  }
}

function actionOf(raw: unknown): HomeWorkflowAction | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (a.kind === "fork" && str(a.from) && str(a.name)) return { kind: "fork", from: a.from.trim(), name: a.name.trim() };
  if (a.kind === "select" && str(a.name)) return { kind: "select", name: a.name.trim() };
  if (a.kind === "edit" && str(a.name) && isWorkflowOp(a.op)) return { kind: "edit", name: a.name.trim(), op: a.op };
  return null;
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<Record<string, unknown>>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { pack, store, project, conversationId, action, dryRun } = parsed.body ?? {};
  if (!str(pack) || !str(store)) return NextResponse.json({ error: "pack and store are required" }, { status: 400 });
  if (project !== undefined && !str(project)) return NextResponse.json({ error: "project, when given, must be a non-empty string" }, { status: 400 });
  if (dryRun !== undefined && typeof dryRun !== "boolean") return NextResponse.json({ error: "dryRun must be true or false" }, { status: 400 });
  const act = actionOf(action);
  if (!act) return NextResponse.json({ error: "action is not a change this endpoint knows" }, { status: 400 });
  if (!(await registeredMethod(pack.trim()))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    const branch = await requestBranch(conversationId);
    return NextResponse.json(
      await changeHomeWorkflow(pack.trim(), {
        store: store.trim(),
        ...(str(project) ? { project: project.trim() } : {}),
        ...(branch ? { branch } : {}),
        action: act,
        dryRun: dryRun === true,
      }),
    );
  } catch (err) {
    return failure(err);
  }
}
