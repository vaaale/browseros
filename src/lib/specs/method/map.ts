import "server-only";
import type { MethodMap, MethodMapNode } from "./types";

// A method's MAP (076): its workflows as the method itself describes them. The
// map is the pack's (`MethodSource.map`, read from its content roots — the
// active release, then the pack) for the pack's selected modules; BOS draws it
// with no method-specific code. A fork reads its base pack's map, as its runs
// read the base pack's content (FR-006).
//
// A source is item code, so its answer is checked here, at the boundary: a map
// that cannot be drawn at all is an error naming the pack; a node, edge or path
// that cannot be placed is left out of the drawing and NAMED in `problems` —
// never dropped silently (FR-005).

export class MethodMapError extends Error {}

/** The method's map, or null when its source draws none. */
export async function getMethodMap(methodId: string): Promise<MethodMap | null> {
  const { getMethod, methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const { methodSource } = await import("./sources");
  const source = methodSource(pack);
  if (!source?.map) return null;
  const descriptor = getMethod(pack);
  if (!descriptor) throw new Error(`No installed method "${pack}".`);
  const { methodContentRoots } = await import("./releases");
  const { selectedModules } = await import("./modules");
  const raw = await source.map({ roots: await methodContentRoots(pack), selected: await selectedModules(descriptor) });
  return checkMethodMap(pack, raw);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Check a source's map: throw on a shape BOS cannot draw; report what it
 *  cannot place. Returns the drawable map with `problems` filled in. */
export function checkMethodMap(pack: string, raw: unknown): MethodMap {
  const bad = (what: string) => new MethodMapError(`The "${pack}" method's map is malformed: ${what}.`);
  if (!isObj(raw)) throw bad("it is not an object");
  const { stages, nodes, edges, paths, problems } = raw;
  if (!Array.isArray(stages) || !stages.every((s) => isObj(s) && isStr(s.id) && isStr(s.label) && (s.anytime === undefined || typeof s.anytime === "boolean"))) {
    throw bad("stages must be a list of { id, label, anytime? }");
  }
  if (!Array.isArray(nodes) || !nodes.every((n) => isObj(n) && isStr(n.id) && isStr(n.label) && isStr(n.stage) && isStr(n.module))) {
    throw bad("nodes must be a list of { id, label, stage, module }");
  }
  if (!Array.isArray(edges) || !edges.every((e) => isObj(e) && isStr(e.from) && isStr(e.to) && (e.kind === "before" || e.kind === "next"))) {
    throw bad('edges must be a list of { from, to, kind: "before" | "next" }');
  }
  if (paths !== undefined && (!Array.isArray(paths) || !paths.every((p) => isObj(p) && isStr(p.id) && isStr(p.label) && Array.isArray(p.nodes) && p.nodes.every(isStr)))) {
    throw bad("paths must be a list of { id, label, nodes: [ids] }");
  }
  if (problems !== undefined && (!Array.isArray(problems) || !problems.every((p) => typeof p === "string"))) {
    throw bad("problems must be a list of strings");
  }

  const out: string[] = [...((problems as string[] | undefined) ?? [])];
  const stageIds = new Set((stages as { id: string }[]).map((s) => s.id));
  const placed = (nodes as MethodMapNode[]).filter((n) => {
    if (stageIds.has(n.stage)) return true;
    out.push(`The workflow "${n.id}" is in a stage the map does not declare ("${n.stage}").`);
    return false;
  });
  const known = new Set(placed.map((n) => n.id));
  const drawnEdges = (edges as MethodMap["edges"]).filter((e) => {
    const missing = [e.from, e.to].find((id) => !known.has(id));
    if (missing === undefined) return true;
    out.push(`An arrow names "${missing}", which is not on the map.`);
    return false;
  });
  const drawnPaths = (paths as MethodMap["paths"])?.map((p) => ({
    ...p,
    nodes: p.nodes.filter((id) => {
      if (known.has(id)) return true;
      out.push(`The path "${p.label}" names "${id}", which is not on the map.`);
      return false;
    }),
  }));
  return {
    stages: stages as MethodMap["stages"],
    nodes: placed,
    edges: drawnEdges,
    ...(drawnPaths ? { paths: drawnPaths } : {}),
    problems: out,
  };
}
