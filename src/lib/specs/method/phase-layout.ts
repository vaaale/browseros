import type { EdgeKind } from "./graph";

// Where Build Studio draws a unit's phases (088). Framework-free: the header's
// PhaseGraph imports it, and a test checks it without a DOM. The Workflow
// canvas keeps its one row in declared order; this is the small view, laid out
// by dependency so phases that can run at the same time read as such.
//
// - A phase sits one column after the latest of its sources; one with none sits
//   one column after the phase declared before it, so a standalone phase keeps
//   its place in the method's order. Phases in a column stack, in declared order.
// - Only an edge from an EARLIER-declared phase moves a phase. Flow edges are
//   derived and may point backwards; following them would let a cycle decide —
//   or hang — the layout. A backward edge is still returned, to be drawn.
// - Collapsed, a column shows one phase: the first declared on the method's
//   longest path, else its first linked phase, else its first. The others are
//   `hidden` (drawn as dots).

export interface LayoutEdge {
  from: string;
  to: string;
  kind: EdgeKind;
}

export interface PhaseLayout {
  /** Column → its phases, top to bottom in declared order. */
  columns: string[][];
  /** One per column: the phase a collapsed row shows, and the column's others. */
  collapsed: { shown: string; hidden: string[] }[];
  /** One edge per pair, the strongest kind: a pack may declare the same pair as
   *  both an artifact and a flow (spec-kit's specify → plan), and two lines on
   *  one path draw as one muddier line. */
  edges: LayoutEdge[];
}

const STRENGTH: Record<EdgeKind, number> = { gate: 3, artifact: 2, flow: 1 };

function strongestPerPair(order: string[], edges: LayoutEdge[]): LayoutEdge[] {
  const known = new Set(order);
  const byPair = new Map<string, LayoutEdge>();
  for (const e of edges) {
    if (!known.has(e.from) || !known.has(e.to) || e.from === e.to) continue;
    const key = `${e.from}\u0000${e.to}`;
    const had = byPair.get(key);
    if (!had || STRENGTH[e.kind] > STRENGTH[had.kind]) byPair.set(key, { from: e.from, to: e.to, kind: e.kind });
  }
  return [...byPair.values()];
}

export function layoutPhases(order: string[], allEdges: LayoutEdge[]): PhaseLayout {
  const edges = strongestPerPair(order, allEdges);
  const index = new Map(order.map((id, i) => [id, i]));
  const forward = edges.filter((e) => index.get(e.from)! < index.get(e.to)!);

  const col = new Map<string, number>();
  order.forEach((id, i) => {
    const sources = forward.filter((e) => e.to === id).map((e) => col.get(e.from)!);
    col.set(id, sources.length ? Math.max(...sources) + 1 : i === 0 ? 0 : col.get(order[i - 1])! + 1);
  });
  const columns: string[][] = [];
  for (const id of order) (columns[col.get(id)!] ??= []).push(id);
  const dense = columns.filter((c) => c !== undefined);

  // Longest path through each phase over the forward edges — a DAG, as each
  // points later in the declared order, so one pass each way settles it.
  const into = new Map<string, number>(), outOf = new Map<string, number>();
  for (const id of order) into.set(id, Math.max(0, ...forward.filter((e) => e.to === id).map((e) => into.get(e.from)! + 1)));
  for (const id of [...order].reverse()) outOf.set(id, Math.max(0, ...forward.filter((e) => e.from === id).map((e) => outOf.get(e.to)! + 1)));
  const length = (id: string) => into.get(id)! + outOf.get(id)!;
  const longest = Math.max(0, ...order.map(length));
  const linked = (id: string) => edges.some((e) => e.from === id || e.to === id);

  const collapsed = dense.map((c) => {
    const shown = (longest > 0 ? c.find((id) => length(id) === longest) : undefined) ?? c.find(linked) ?? c[0];
    return { shown, hidden: c.filter((id) => id !== shown) };
  });
  return { columns: dense, collapsed, edges };
}
