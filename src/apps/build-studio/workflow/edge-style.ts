import type { EdgeKind } from "@/lib/specs/method/graph";

/** How each kind of dependency is drawn — one palette for the Workflow tab and
 *  the header's phase graph (088), so the same edge reads the same in both.
 *  A gate is enforced, so it is the one coloured line; an artifact is declared;
 *  a flow is derived, so it is dashed. */
export const EDGE_STROKE: Record<EdgeKind, { stroke: string; dash: string | undefined }> = {
  gate: { stroke: "#a78bfa", dash: undefined },
  artifact: { stroke: "#ffffff66", dash: undefined },
  flow: { stroke: "#ffffff40", dash: "3 2" },
};
