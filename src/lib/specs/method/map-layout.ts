import type { MethodMap } from "./types";

// Where the Map draws each workflow (076 FR-003). Framework-free: Build Studio's
// MethodMapPanel imports it, and a test can check it without a DOM.
//
// One lane per stage, in the map's stage order. Inside a lane, a workflow's
// column is the length of its longest chain of "before" arrows from workflows
// in the SAME lane — "comes before" reads left to right. "Usually next" arrows
// are suggestions and do not move anything. A cycle (two workflows each saying
// the other comes first) cannot be ordered, so a node already on the current
// chain is not followed again; the cycle's nodes still all appear.

export interface MapLayout {
  lanes: { stage: MethodMap["stages"][number]; columns: string[][] }[];
}

export function layoutMap(map: MethodMap): MapLayout {
  const stageOf = new Map(map.nodes.map((n) => [n.id, n.stage]));
  const before = new Map<string, string[]>();
  for (const e of map.edges) {
    if (e.kind !== "before" || stageOf.get(e.from) !== stageOf.get(e.to)) continue;
    before.set(e.to, [...(before.get(e.to) ?? []), e.from]);
  }
  const depth = new Map<string, number>();
  const depthOf = (id: string, onChain: Set<string>): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    onChain.add(id);
    let d = 0;
    for (const prior of before.get(id) ?? []) {
      if (!onChain.has(prior)) d = Math.max(d, depthOf(prior, onChain) + 1);
    }
    onChain.delete(id);
    depth.set(id, d);
    return d;
  };
  return {
    lanes: map.stages.map((stage) => {
      const columns: string[][] = [];
      for (const n of map.nodes) {
        if (n.stage !== stage.id) continue;
        const d = depthOf(n.id, new Set());
        while (columns.length <= d) columns.push([]);
        columns[d].push(n.id);
      }
      return { stage, columns: columns.filter((c) => c.length > 0) };
    }),
  };
}
