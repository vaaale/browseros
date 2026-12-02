import "server-only";
import path from "path";
import type { CustomiseEdit, CustomiseResult, CustomiseScope, MethodPerson, MethodTopology, TopologySpawn, TopologyStep } from "./types";

// Inside a method's workflow, and its people (077). The shape is the pack's
// (`MethodSource.topology` / `people`); BOS decides WHOSE values are shown and
// checks what item code answered before a panel draws it.
//
// Whose values: a fork's are its base pack's (as its runs read them, 076
// FR-006). A chosen project must be a store the method governs WITH its
// runtime installed: a project's overrides live in that runtime directory
// (BMAD's `_bmad/custom/`), so without one there is nothing of the project's
// to show — saying so beats quietly showing the shipped values under its name.

/** The pack's answer cannot be drawn. */
export class MethodInsideError extends Error {}
/** The chosen project cannot be used for this method. */
export class MethodProjectError extends Error {}
/** The method has no such workflow. */
export class UnknownWorkflowError extends Error {}

export interface Context { pack: string; roots: string[]; projectRoot?: string; runtimeDir?: string; writable?: boolean; why?: string }

/** A home the views show values for, or customise: a store, and the Project
 *  where the store keeps one runtime per Project (079). */
export interface HomeRequest { store: string; project?: string }

export async function contextFor(methodId: string, home?: HomeRequest, branch?: string): Promise<Context> {
  const { getMethod, methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  if (!getMethod(pack)) throw new Error(`No installed method "${pack}".`);
  const { methodContentRoots } = await import("./releases");
  const roots = await methodContentRoots(pack);
  if (!home) return { pack, roots };
  const { homesGovernedBy, projectRuntimeStatus } = await import("./project-runtime");
  const name = home.project ? `${home.store}/${home.project}` : home.store;
  if (!(await homesGovernedBy(pack, branch)).some((h) => h.store === home.store && h.project === home.project)) {
    throw new MethodProjectError(`"${name}" does not use the "${pack}" method.`);
  }
  const st = await projectRuntimeStatus(home, branch);
  if (st.blocked) throw new MethodProjectError(st.blocked);
  if (!st.spec || st.missing) {
    throw new MethodProjectError(`The "${pack}" runtime is not installed in "${name}" — install it from Setup to see its values.`);
  }
  return { pack, roots, projectRoot: st.projectRoot, runtimeDir: path.join(st.projectRoot, st.spec.dir), writable: st.writable, ...(st.why ? { why: st.why } : {}) };
}

/** One workflow's inside; null when the method's source draws none. */
export async function getMethodTopology(methodId: string, skill: string, home?: HomeRequest, branch?: string): Promise<MethodTopology | null> {
  const { methodReleasePack } = await import("./registry");
  const { methodSource } = await import("./sources");
  const source = methodSource(methodReleasePack(methodId));
  if (!source?.topology) return null;
  const ctx = await contextFor(methodId, home, branch);
  const raw = await source.topology({ roots: ctx.roots, skill, ...(ctx.projectRoot ? { projectRoot: ctx.projectRoot, runtimeDir: ctx.runtimeDir } : {}) });
  if (raw === null) throw new UnknownWorkflowError(`The "${ctx.pack}" method has no workflow "${skill}".`);
  return checkTopology(ctx.pack, raw);
}

/** The method's personas; null when its source has none. */
export async function getMethodPeople(methodId: string, home?: HomeRequest, branch?: string): Promise<MethodPerson[] | null> {
  const { methodReleasePack } = await import("./registry");
  const { methodSource } = await import("./sources");
  const source = methodSource(methodReleasePack(methodId));
  if (!source?.people) return null;
  const ctx = await contextFor(methodId, home, branch);
  const raw = await source.people({ roots: ctx.roots, ...(ctx.projectRoot ? { projectRoot: ctx.projectRoot, runtimeDir: ctx.runtimeDir } : {}) });
  return checkPeople(ctx.pack, raw);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function isSpawn(s: unknown): s is TopologySpawn {
  return isObj(s) && isStr(s.id) && isStr(s.label) && typeof s.together === "boolean" &&
    (s.point === undefined || (isObj(s.point) && isStr(s.point.key)));
}

function isStep(s: unknown): s is TopologyStep {
  return isObj(s) && isStr(s.id) && isStr(s.label) && isStrList(s.gates) && Array.isArray(s.spawns) && s.spawns.every(isSpawn) &&
    (s.sets === undefined || (Array.isArray(s.sets) && s.sets.every((x) => isObj(x) && isStr(x.key))));
}

/** Throw on a shape BOS cannot draw; drop and NAME a route to an unknown step. */
export function checkTopology(pack: string, raw: unknown): MethodTopology {
  const bad = (what: string) => new MethodInsideError(`The "${pack}" method's workflow view is malformed: ${what}.`);
  if (!isObj(raw) || !isStr(raw.skill) || !isStr(raw.label)) throw bad("it needs a skill and a label");
  if (!Array.isArray(raw.steps) || !raw.steps.every(isStep)) throw bad("steps must be a list of { id, label, gates, spawns: [{ id, label, together }] }");
  if (!Array.isArray(raw.routes) || !raw.routes.every((r) => isObj(r) && isStr(r.from) && isStr(r.to) && typeof r.label === "string")) {
    throw bad("routes must be a list of { from, to, label }");
  }
  if (!Array.isArray(raw.settings) || !raw.settings.every((p) => isObj(p) && isStr(p.key) && ["scalar", "list", "keyed"].includes(p.kind as string))) {
    throw bad("settings must be a list of { key, kind, value }");
  }
  if (raw.stale !== undefined && !isStrList(raw.stale)) throw bad("stale must be a list of strings");
  const stale = [...((raw.stale as string[] | undefined) ?? [])];
  const steps = raw.steps as TopologyStep[];
  const known = new Set(steps.map((s) => s.id));
  const routes = (raw.routes as MethodTopology["routes"]).filter((r) => {
    const missing = [r.from, r.to].find((id) => !known.has(id));
    if (missing === undefined) return true;
    stale.push(`A route names the step "${missing}", which this workflow does not have.`);
    return false;
  });
  return { ...(raw as unknown as MethodTopology), routes, stale };
}

function checkPeople(pack: string, raw: unknown): MethodPerson[] {
  const ok = isObj(raw) && Array.isArray(raw.people) && raw.people.every((p) =>
    isObj(p) && isStr(p.skill) && isStr(p.name) && isStrList(p.principles) &&
    Array.isArray(p.menu) && p.menu.every((m) => isObj(m) && typeof m.code === "string" && typeof m.description === "string"));
  if (!ok) throw new MethodInsideError(`The "${pack}" method's people are malformed: expected { people: [{ skill, name, principles, menu }] }.`);
  return (raw as { people: MethodPerson[] }).people;
}

// ── Customising (078) ─────────────────────────────────────────────────────────
//
// The method writes its own override format (`MethodSource.customize`); BOS
// owns the request and its gate. A project is REQUIRED — customisations live in
// its runtime directory, and writing there is the user's explicit action (the
// panel's Save, after a preview). A refusal the method gives (an edit its merge
// cannot express) is the method's answer, reported as such.

/** The method declined the edit, with its reason. */
export class CustomiseRefusedError extends Error {}
/** The method has no customisation writer. */
export class NotCustomisableError extends Error {}

export async function customiseWorkflow(
  methodId: string,
  req: { store: string; project?: string; branch?: string; skill: string; scope: CustomiseScope; edit: CustomiseEdit; dryRun: boolean },
): Promise<CustomiseResult> {
  const { methodReleasePack } = await import("./registry");
  const { methodSource } = await import("./sources");
  const pack = methodReleasePack(methodId);
  const source = methodSource(pack);
  if (!source?.customize) throw new NotCustomisableError(`The "${pack}" method cannot be customised from BOS.`);
  if (!req.store) throw new MethodProjectError("Choose a project: customisations are written into its repository.");
  const ctx = await contextFor(methodId, { store: req.store, ...(req.project ? { project: req.project } : {}) }, req.branch);
  // A customisation is a write into the project's repository: the store's
  // gate applies (079), a dry run included — previewing a change that could
  // not be saved would be the misleading half of a refusal.
  if (!ctx.writable) throw new MethodProjectError(ctx.why ?? "This project cannot be written on the current branch.");
  let raw: CustomiseResult;
  try {
    raw = await source.customize({
      roots: ctx.roots,
      skill: req.skill,
      projectRoot: ctx.projectRoot!,
      runtimeDir: ctx.runtimeDir!,
      scope: req.scope,
      edit: req.edit,
      dryRun: req.dryRun,
    });
  } catch (err) {
    // The contract's one expected answer besides success; anything else is a
    // failure and propagates.
    if (err instanceof Error && err.name === "CustomiseRefused") throw new CustomiseRefusedError(err.message);
    throw err;
  }
  const r = raw as unknown as Record<string, unknown>;
  if (!isObj(r) || !isStr(r.file) || typeof r.before !== "string" || typeof r.after !== "string" || (r.notes !== undefined && !isStrList(r.notes))) {
    throw new MethodInsideError(`The "${pack}" method's customisation answer is malformed: expected { file, before, after, notes?, topology }.`);
  }
  const inCustomDir = path.relative(ctx.runtimeDir!, r.file as string);
  if (inCustomDir.startsWith("..") || path.isAbsolute(inCustomDir)) {
    throw new MethodInsideError(`The "${pack}" method reports writing ${r.file as string}, outside the project's runtime ${ctx.runtimeDir}.`);
  }
  return { ...raw, topology: checkTopology(pack, raw.topology) };
}
