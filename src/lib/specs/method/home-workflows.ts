import "server-only";
import path from "path";
import { contextFor, MethodInsideError, MethodProjectError, type HomeRequest } from "./inside";
import type { HomeWorkflow, HomeWorkflowWrite } from "./sources";
import type { WorkflowOp } from "./authoring";

// Workflows that live in the PROJECT (085) — OpenSpec's schemas, forked into the
// repository's `openspec/schemas/<name>/`, selected in its `config.yaml`, and
// committed with it, where OpenSpec's CLI finds them. The method owns the format
// (`MethodSource.homeWorkflows`); BOS owns the request, the store's gate (079)
// and the boundary: every file the method reports must be inside the home's
// runtime directory, and comes back whole, before and after, so the user sees
// the change before saving it.

/** The method has no workflows of its own in a project. */
export class NoHomeWorkflowsError extends Error {}
/** The method declined the change, with its reason. */
export class HomeWorkflowRefusedError extends Error {}

export type HomeWorkflowAction =
  | { kind: "fork"; from: string; name: string }
  | { kind: "select"; name: string }
  | { kind: "edit"; name: string; op: WorkflowOp };

async function sourceOf(methodId: string) {
  const { methodReleasePack } = await import("./registry");
  const { methodSource } = await import("./sources");
  const pack = methodReleasePack(methodId);
  const wf = methodSource(pack)?.homeWorkflows;
  if (!wf) throw new NoHomeWorkflowsError(`The "${pack}" method keeps no workflows in a project.`);
  return { pack, wf };
}

/** What the method calls a home's workflows, and which there are. */
export async function listHomeWorkflows(methodId: string, home: HomeRequest, branch?: string): Promise<{ label: string; workflows: HomeWorkflow[] }> {
  const { pack, wf } = await sourceOf(methodId);
  const ctx = await contextFor(methodId, home, branch);
  const raw = await wf.list({ roots: ctx.roots, projectRoot: ctx.projectRoot!, runtimeDir: ctx.runtimeDir! });
  const ok =
    raw && Array.isArray(raw.workflows) &&
    raw.workflows.every((w) => w && typeof w.name === "string" && (w.where === "project" || w.where === "method") && typeof w.selected === "boolean");
  if (!ok) throw new MethodInsideError(`The "${pack}" method's workflow list is malformed: expected { workflows: [{ name, where, selected }] }.`);
  return { label: wf.label, workflows: raw.workflows };
}

/** Fork, select or edit one of a home's workflows; with `dryRun`, write nothing. */
export async function changeHomeWorkflow(
  methodId: string,
  req: { store: string; project?: string; branch?: string; action: HomeWorkflowAction; dryRun: boolean },
): Promise<HomeWorkflowWrite> {
  const { pack, wf } = await sourceOf(methodId);
  const ctx = await contextFor(methodId, { store: req.store, ...(req.project ? { project: req.project } : {}) }, req.branch);
  // A write into the project's repository: the store's gate applies, a dry run
  // included — previewing a change that could not be saved would mislead.
  if (!ctx.writable) throw new MethodProjectError(ctx.why ?? "This project cannot be written on the current branch.");
  const base = { roots: ctx.roots, projectRoot: ctx.projectRoot!, runtimeDir: ctx.runtimeDir!, dryRun: req.dryRun };
  const a = req.action;
  let raw: HomeWorkflowWrite;
  try {
    raw =
      a.kind === "fork"
        ? await wf.fork({ ...base, from: a.from, name: a.name })
        : a.kind === "select"
          ? await wf.select({ ...base, name: a.name })
          : await wf.edit({ ...base, name: a.name, op: a.op });
  } catch (err) {
    // The contract's one expected answer besides success.
    if (err instanceof Error && err.name === "HomeWorkflowRefused") throw new HomeWorkflowRefusedError(err.message);
    throw err;
  }
  const ok =
    raw && Array.isArray(raw.files) &&
    raw.files.every((f) => f && typeof f.file === "string" && typeof f.before === "string" && typeof f.after === "string") &&
    (raw.notes === undefined || (Array.isArray(raw.notes) && raw.notes.every((n) => typeof n === "string")));
  if (!ok) throw new MethodInsideError(`The "${pack}" method's answer is malformed: expected { files: [{ file, before, after }], notes? }.`);
  for (const f of raw.files) {
    const rel = path.relative(ctx.runtimeDir!, f.file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new MethodInsideError(`The "${pack}" method reports writing ${f.file}, outside the project's runtime ${ctx.runtimeDir}.`);
    }
  }
  return raw;
}
