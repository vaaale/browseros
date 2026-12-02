"use client";

import { useMemo, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, CircleHelp } from "lucide-react";
import type { PhaseState, PipelinePhase, UnitPhaseGraph } from "@/lib/specs/types";
import { layoutPhases, type LayoutEdge, type PhaseLayout } from "@/lib/specs/method/phase-layout";
import { readLocal, writeLocal } from "@/lib/browser-storage";
import { EDGE_STROKE } from "./workflow/edge-style";

// A unit's phases as a small graph (088), in the header above an open artifact.
//
// Collapsed by default to ONE row — the height of the chip row it replaced —
// because the header sits above whatever is being read. Hover floats the whole
// graph over the artifact (nothing below moves); the chevron pins it open in
// the header, remembered like the pane widths. Where things go is
// `layoutPhases`; this file only draws it.

const NODE_W = 82;
const NODE_H = 20;
const GAP_X = 18;
const GAP_Y = 6;
/** Height an edge that skips a column bows to, above the rows. */
const ARC = 12;
const DOT = 6;
const DOT_GAP = 2;
const PIN_KEY = "bos.buildStudio.phaseGraphPinned";

export function phaseClass(state: PhaseState): string {
  if (state === "done") return "border-emerald-500/30 bg-emerald-500/15 text-emerald-300";
  if (state === "pending") return "border-amber-500/30 bg-amber-500/10 text-amber-300";
  // `blocked` must not look like `na`. They mean opposite things to a user:
  // `na` is "this step does not apply here", `blocked` is "this step applies
  // and is unreachable until a prerequisite completes". Rendering both as
  // dimmed grey hides real work from whoever is looking for what to do next.
  if (state === "blocked") return "border-rose-500/30 bg-rose-500/10 text-rose-300/80";
  return "border-white/10 bg-white/5 text-white/30";
}

interface Props {
  phases: PipelinePhase[];
  /** The unit's own method's names for the states (047). */
  stateLabels: Record<string, string>;
  graph: UnitPhaseGraph;
  /** Opens a store-prefixed path in the centre panel. */
  onOpen: (path: string) => void;
}

export function PhaseGraph({ phases, stateLabels, graph, onOpen }: Props) {
  // Rendered only once a unit has loaded — never on the server — so reading
  // the preference up front cannot mismatch a server render.
  const [pinned, setPinned] = useState(() => readLocal(PIN_KEY) === "1");
  const layout = useMemo(() => layoutPhases(phases.map((p) => p.id), graph.edges), [phases, graph.edges]);
  const view: View = { byId: new Map(phases.map((p) => [p.id, p])), graph, stateLabels, onOpen };
  const togglePin = () => {
    setPinned(!pinned);
    writeLocal(PIN_KEY, pinned ? "0" : "1");
  };
  const tools = (
    <>
      <Legend stateLabels={stateLabels} />
      <button
        type="button"
        onClick={togglePin}
        className="rounded p-0.5 text-white/30 hover:bg-white/10 hover:text-white/70"
        title={pinned ? "Collapse to one row" : "Keep the whole graph open"}
      >
        {pinned ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
      </button>
    </>
  );

  if (pinned) {
    return (
      <div data-testid="phase-graph" data-pinned="true" className="flex items-start gap-1">
        <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:thin]"><FullGraph layout={layout} view={view} /></div>
        {tools}
      </div>
    );
  }
  return (
    <div data-testid="phase-graph" className="group/pg relative">
      <div className="flex items-center gap-1">
        {/* One row even when the method is wider than the pane: a scrollbar
            would add a row's height, so there is none — the wheel scrolls it,
            and the row fades where it is cut. */}
        <div className="min-w-0 flex-1 overflow-x-auto [mask-image:linear-gradient(to_right,#000_calc(100%-24px),transparent)] [scrollbar-width:none]">
          <CollapsedRow layout={layout} view={view} />
        </div>
        {tools}
      </div>
      {/* Inside the group, so it stays open while the pointer is on it. The
          delay is on the way in only: passing across the header does not flash it. */}
      <div className="invisible absolute -left-2 -top-1.5 z-20 max-w-[calc(100%+16px)] rounded-md border border-white/10 bg-[#0f1117] px-2 py-1.5 opacity-0 shadow-2xl shadow-black/60 transition-[opacity,visibility] group-hover/pg:visible group-hover/pg:opacity-100 group-hover/pg:delay-200">
        <div className="flex items-start gap-1">
          <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:thin]"><FullGraph layout={layout} view={view} /></div>
          {tools}
        </div>
      </div>
    </div>
  );
}

interface View {
  byId: Map<string, PipelinePhase>;
  graph: UnitPhaseGraph;
  stateLabels: Record<string, string>;
  onOpen: (path: string) => void;
}

function describe(view: View, id: string): string {
  const p = view.byId.get(id);
  const optional = view.graph.phases[id]?.optional ? " · optional" : "";
  return `${p?.label ?? id}: ${p ? (view.stateLabels[p.state] ?? p.state) : "?"}${optional}`;
}

/** Today's chip, on an opaque backing so no edge shows through it. A phase
 *  whose file exists opens it. */
function Node({ id, view, x, y }: { id: string; view: View; x: number; y: number }) {
  const p = view.byId.get(id);
  const info = view.graph.phases[id];
  const cls = `flex h-full w-full items-center justify-center rounded border px-1.5 text-[10px] font-medium ${phaseClass(p?.state ?? "na")}${info?.optional ? " border-dashed" : ""}`;
  const text = <span className="truncate">{p?.label ?? id}</span>;
  return (
    <span data-phase={id} className="absolute rounded bg-[#0f1117]" style={{ left: x, top: y, width: NODE_W, height: NODE_H }}>
      {info?.artifact ? (
        <button
          type="button"
          onClick={() => view.onOpen(info.artifact!)}
          className={`${cls} cursor-pointer hover:brightness-125`}
          title={`${describe(view, id)} — open ${info.artifact.split("/").pop()}`}
        >
          {text}
        </button>
      ) : (
        <span className={cls} title={describe(view, id)}>{text}</span>
      )}
    </span>
  );
}

function EdgePath({ d, kind }: { d: string; kind: LayoutEdge["kind"] }) {
  return <path d={d} fill="none" stroke={EDGE_STROKE[kind].stroke} strokeWidth={1} strokeDasharray={EDGE_STROKE[kind].dash} />;
}

/** Every phase: one column after what it depends on, a column's phases stacked. */
function FullGraph({ layout, view }: { layout: PhaseLayout; view: View }) {
  const col = new Map<string, number>(), row = new Map<string, number>();
  layout.columns.forEach((c, ci) => c.forEach((id, ri) => { col.set(id, ci); row.set(id, ri); }));
  const reach = (e: LayoutEdge) => col.get(e.to)! - col.get(e.from)!;
  // An edge that does not go to the next column bows ABOVE the rows, as the
  // Workflow tab's arcs do, so it never runs behind — and seems to belong to —
  // a node it passes. The band is there only when such an edge is.
  const top = layout.edges.some((e) => reach(e) !== 1 && reach(e) !== 0) ? ARC + 4 : 0;
  const rows = Math.max(...layout.columns.map((c) => c.length));
  const w = layout.columns.length * (NODE_W + GAP_X) - GAP_X;
  const h = top + rows * (NODE_H + GAP_Y) - GAP_Y;
  const x = (id: string) => col.get(id)! * (NODE_W + GAP_X);
  const y = (id: string) => top + row.get(id)! * (NODE_H + GAP_Y);
  const d = (e: LayoutEdge): string => {
    const r = reach(e);
    if (r === 1) {
      const x1 = x(e.from) + NODE_W, y1 = y(e.from) + NODE_H / 2, x2 = x(e.to), y2 = y(e.to) + NODE_H / 2, mx = (x1 + x2) / 2;
      return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    }
    if (r === 0) {
      // Two phases of one column (a backward flow): loop out to the right.
      const x1 = x(e.from) + NODE_W, y1 = y(e.from) + NODE_H / 2, y2 = y(e.to) + NODE_H / 2, out = x1 + GAP_X / 2;
      return `M${x1},${y1} C${out},${y1} ${out},${y2} ${x1},${y2}`;
    }
    const x1 = x(e.from) + NODE_W / 2, x2 = x(e.to) + NODE_W / 2;
    return `M${x1},${y(e.from)} C${x1},${top - ARC} ${x2},${top - ARC} ${x2},${y(e.to)}`;
  };
  return (
    <div className="relative shrink-0" style={{ width: w, height: h }}>
      <svg className="absolute inset-0" width={w} height={h} aria-hidden>
        {layout.edges.map((e) => <EdgePath key={`${e.from}>${e.to}`} d={d(e)} kind={e.kind} />)}
      </svg>
      {layout.columns.flat().map((id) => <Node key={id} id={id} view={view} x={x(id)} y={y(id)} />)}
    </div>
  );
}

/** One row: each column's shown phase, the column's others as dots in their
 *  state colours. Only edges between neighbouring shown phases are drawn — a
 *  longer one needs the band above, which one row has no room for. */
function CollapsedRow({ layout, view }: { layout: PhaseLayout; view: View }) {
  const badgeW = (hidden: string[]) => (hidden.length ? 5 + hidden.length * (DOT + DOT_GAP) + 3 : 0);
  const xs: number[] = [];
  layout.collapsed.forEach((c, i) => { xs[i] = i === 0 ? 0 : xs[i - 1] + NODE_W + badgeW(layout.collapsed[i - 1].hidden) + GAP_X; });
  const last = layout.collapsed.length - 1;
  const w = xs[last] + NODE_W + badgeW(layout.collapsed[last].hidden);
  const colOf = new Map(layout.collapsed.map((c, i) => [c.shown, i]));
  const edges = layout.edges.filter((e) => colOf.has(e.from) && colOf.has(e.to) && colOf.get(e.to)! - colOf.get(e.from)! === 1);
  return (
    <div className="relative shrink-0" style={{ width: w, height: NODE_H }}>
      <svg className="absolute inset-0" width={w} height={NODE_H} aria-hidden>
        {edges.map((e) => {
          const a = colOf.get(e.from)!;
          const x1 = xs[a] + NODE_W + badgeW(layout.collapsed[a].hidden), x2 = xs[colOf.get(e.to)!];
          return <EdgePath key={`${e.from}>${e.to}`} d={`M${x1},${NODE_H / 2} L${x2},${NODE_H / 2}`} kind={e.kind} />;
        })}
      </svg>
      {layout.collapsed.map((c, i) => (
        <span key={c.shown}>
          <Node id={c.shown} view={view} x={xs[i]} y={0} />
          {c.hidden.length > 0 && (
            <span
              className="absolute flex items-center gap-[2px] rounded border border-white/10 bg-[#0f1117] px-[3px]"
              style={{ left: xs[i] + NODE_W + 2, top: 3, height: NODE_H - 6 }}
              title={c.hidden.map((id) => describe(view, id)).join("\n")}
            >
              {c.hidden.map((id) => (
                <span
                  key={id}
                  className={`rounded-full border ${phaseClass(view.byId.get(id)?.state ?? "na")}${view.graph.phases[id]?.optional ? " border-dashed" : ""}`}
                  style={{ width: DOT, height: DOT }}
                />
              ))}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

function Legend({ stateLabels }: { stateLabels: Record<string, string> }) {
  const chip = "rounded border px-1.5 py-0.5 text-[10px]";
  return (
    <span className="group/help relative">
      <span className="block rounded p-0.5 text-white/30 hover:bg-white/10 hover:text-white/70" aria-label="How to read this">
        <CircleHelp size={12} />
      </span>
      <span className="invisible absolute right-0 top-5 z-30 w-72 rounded border border-white/10 bg-[#15171e] p-2.5 text-[11px] leading-relaxed text-white/60 shadow-xl group-hover/help:visible">
        <span className="mb-1 block font-medium text-white/90">Reading the graph</span>
        <span className="flex flex-wrap gap-1 pb-1.5">
          {(["done", "pending", "blocked", "na"] as const).map((s) => (
            <span key={s} className={`${chip} ${phaseClass(s)}`}>{stateLabels[s] ?? s}</span>
          ))}
          <span className={`${chip} border-dashed border-white/30 text-white/50`}>Optional</span>
        </span>
        A phase sits after what it depends on; stacked phases can run at the same time. Collapsed, a column shows one
        phase and its others as dots. Violet: a gate; white: reads that phase&apos;s file; dashed: usually next. Click a
        phase to open the file it wrote.
      </span>
    </span>
  );
}
