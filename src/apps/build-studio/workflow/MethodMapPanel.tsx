"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { TriangleAlert, Star, X, Users, LogIn } from "lucide-react";
import type { MethodMap, MethodMapNode } from "@/lib/specs/method/types";
import { layoutMap } from "@/lib/specs/method/map-layout";
import { MethodInsidePanel } from "./MethodInsidePanel";
import { MethodPeoplePanel } from "./MethodPeoplePanel";

// A method's MAP (076): its workflows as the method itself describes them — the
// pack's `MethodSource.map`, drawn with no method-specific code.
//
// Stages left to right (a stage's workflows columned by what comes before them,
// `layoutMap`); an `anytime` stage is a row of its own below, because its
// workflows are not steps. Solid arrows: "comes before". Dashed: "usually
// next" — suggestions, which is all most of a method's order is. Arrows that
// touch an anytime workflow are drawn only while one end is selected: they would
// otherwise cross the whole map.
//
// Node shape and colours are WorkflowCanvas's, including its OPAQUE fills (a
// translucent fill lets the edge layer show through the node).

const NODE_W = 160;
const NODE_H = 56;
const GAP_X = 44;
const GAP_Y = 14;
const STAGE_GAP = 36;
const HEAD = 26;
const PAD = 12;

const EDGE = {
  before: { stroke: "#ffffff66", dash: undefined as string | undefined, marker: "mm-a-before" },
  next: { stroke: "#ffffff40", dash: "4 3", marker: "mm-a-next" },
  path: { stroke: "#a78bfa", marker: "mm-a-path" },
};

interface Box { x: number; y: number; anytime: boolean }

type Focus = { kind: "map" } | { kind: "inside"; skill: string } | { kind: "people" };
/** A home the method governs (079): a store, and its Project where the store
 *  keeps one runtime per Project. */
export interface ViewHome { store: string; project?: string }
interface HomeRow extends ViewHome { installed: boolean }
const homeKey = (h: ViewHome) => (h.project ? `${h.store}/${h.project}` : h.store);

/** The Map, and the two views reached from it (077): inside a workflow, and
 *  the people. One project selector serves all three — with a project chosen,
 *  the inside and the people show the values that project runs. */
export function MethodMapPanel({ methodId, map, branch = "", conversationId }: { methodId: string; map: MethodMap; branch?: string; conversationId?: string }) {
  const [focus, setFocus] = useState<Focus>({ kind: "map" });
  const [chosen, setChosen] = useState("");
  const [stores, setStores] = useState<HomeRow[]>([]);
  const [storesError, setStoresError] = useState("");

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await fetch(`/api/methods/setup?pack=${encodeURIComponent(methodId)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`);
        const d = (await r.json()) as { homes?: HomeRow[]; error?: string };
        if (!alive) return;
        if (!r.ok) { setStoresError(d.error ?? `Could not list the projects (HTTP ${r.status}).`); return; }
        setStores(d.homes ?? []);
        setStoresError("");
      } catch (e) {
        if (alive) setStoresError((e as Error).message);
      }
    })();
    return () => { alive = false; };
  }, [methodId, branch, conversationId]);

  const open = (skill: string) => setFocus({ kind: "inside", skill });
  const installed = stores.filter((s) => s.installed);
  const home = installed.find((h) => homeKey(h) === chosen) ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(installed.length > 0 || storesError) && focus.kind !== "map" && (
        <div className="flex shrink-0 items-center gap-2 border-b border-white/10 px-4 py-1.5 text-[11px] text-white/55">
          {storesError ? (
            <span className="text-amber-200">{storesError}</span>
          ) : (
            <>
              <span>Values:</span>
              <select value={chosen} onChange={(e) => setChosen(e.target.value)} className="rounded border border-white/10 bg-black/30 px-1.5 py-0.5 text-[11px] text-white/80 outline-none" data-testid="inside-project">
                <option value="">as the method ships them</option>
                {installed.map((h) => <option key={homeKey(h)} value={homeKey(h)}>as {homeKey(h)} runs them</option>)}
              </select>
            </>
          )}
        </div>
      )}
      {focus.kind === "map" && <MapView map={map} onOpen={open} onPeople={() => setFocus({ kind: "people" })} />}
      {focus.kind === "inside" && (
        <MethodInsidePanel methodId={methodId} skill={focus.skill} home={home} branch={branch} conversationId={conversationId} onBack={() => setFocus({ kind: "map" })} onOpen={open} />
      )}
      {focus.kind === "people" && (
        <MethodPeoplePanel methodId={methodId} home={home} branch={branch} conversationId={conversationId} onBack={() => setFocus({ kind: "map" })} onOpen={open} />
      )}
    </div>
  );
}

function MapView({ map, onOpen, onPeople }: { map: MethodMap; onOpen: (skill: string) => void; onPeople: () => void }) {
  const [pathId, setPathId] = useState<string | null>(null);
  const [module, setModule] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const byId = useMemo(() => new Map(map.nodes.map((n) => [n.id, n])), [map]);
  const modules = useMemo(() => [...new Set(map.nodes.map((n) => n.module))], [map]);

  const { boxes, width, height, heads } = useMemo(() => {
    const layout = layoutMap(map);
    const boxes = new Map<string, Box>();
    const heads: { label: string; x: number; y: number; w: number }[] = [];
    let x = PAD;
    let tallest = 0;
    for (const lane of layout.lanes.filter((l) => !l.stage.anytime && l.columns.length)) {
      const start = x;
      for (const col of lane.columns) {
        col.forEach((id, i) => boxes.set(id, { x, y: PAD + HEAD + i * (NODE_H + GAP_Y), anytime: false }));
        tallest = Math.max(tallest, col.length);
        x += NODE_W + GAP_X;
      }
      heads.push({ label: lane.stage.label, x: start, y: PAD, w: x - GAP_X - start });
      x += STAGE_GAP - GAP_X;
    }
    const seqWidth = Math.max(x - STAGE_GAP + GAP_X, NODE_W * 4);
    let y = PAD + HEAD + tallest * (NODE_H + GAP_Y) + STAGE_GAP;
    for (const lane of layout.lanes.filter((l) => l.stage.anytime && l.columns.length)) {
      const ids = lane.columns.flat();
      const perRow = Math.max(1, Math.floor((seqWidth - PAD) / (NODE_W + GAP_X)));
      heads.push({ label: lane.stage.label, x: PAD, y, w: seqWidth - PAD * 2 });
      ids.forEach((id, i) =>
        boxes.set(id, { x: PAD + (i % perRow) * (NODE_W + GAP_X), y: y + HEAD + Math.floor(i / perRow) * (NODE_H + GAP_Y), anytime: true }),
      );
      y += HEAD + Math.ceil(ids.length / perRow) * (NODE_H + GAP_Y) + STAGE_GAP;
    }
    return { boxes, width: seqWidth + PAD, height: y - STAGE_GAP + PAD, heads };
  }, [map]);

  const solid = useMemo(() => new Set(map.edges.filter((e) => e.kind === "before").map((e) => `${e.from}>${e.to}`)), [map]);
  const path = map.paths?.find((p) => p.id === pathId);
  const inPath = new Set(path?.nodes ?? []);
  const lit = (n: MethodMapNode) => (!path || inPath.has(n.id)) && (!module || n.module === module);
  const node = selected ? byId.get(selected) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[11px]">
        {!!map.paths?.length && (
          <>
            <span className="text-white/45">Size of work:</span>
            {map.paths.map((p) => (
              <Chip key={p.id} on={pathId === p.id} title={p.description} onClick={() => setPathId(pathId === p.id ? null : p.id)} testId={`map-path-${p.id}`}>
                {p.label}
              </Chip>
            ))}
          </>
        )}
        {modules.length > 1 && (
          <>
            <span className="ml-3 text-white/45">Module:</span>
            <Chip on={module === null} onClick={() => setModule(null)}>All</Chip>
            {modules.map((m) => (
              <Chip key={m} on={module === m} onClick={() => setModule(module === m ? null : m)} testId={`map-module-${m}`}>
                {m}
              </Chip>
            ))}
          </>
        )}
        {map.nodes.some((n) => n.persona) && (
          <button onClick={onPeople} className="ml-3 inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-white/65 hover:bg-white/10" data-testid="map-people">
            <Users size={11} /> People
          </button>
        )}
        <span className="ml-auto inline-flex items-center gap-4 text-[10px] text-white/45">
          <Legend stroke={EDGE.before.stroke} label="comes before" />
          <Legend stroke={EDGE.next.stroke} dash label="usually next" />
          <span className="inline-flex items-center gap-1"><Star size={10} className="fill-amber-300 text-amber-300" /> required</span>
        </span>
      </div>

      {path?.description && (
        <div className="shrink-0 border-b border-violet-400/20 bg-violet-400/10 px-4 py-1.5 text-[11px] text-violet-100">
          {path.label}: {path.description}
          {path.nodes.length === 0 && " No workflow is needed."}
        </div>
      )}

      {!!map.problems?.length && (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-400/20 bg-amber-400/10 px-4 py-2 text-[11px] text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <div>{map.problems.map((p) => <div key={p}>{p}</div>)}</div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto bg-[#0f1117] p-2" data-testid="method-map">
        <svg width={width} height={height} className="max-w-none">
          <defs>
            {[EDGE.before, EDGE.next, EDGE.path].map((s) => (
              <marker key={s.marker} id={s.marker} markerWidth="7" markerHeight="7" refX="6" refY="2.5" orient="auto">
                <path d="M0,0 L0,5 L6,2.5 z" fill={s.stroke} />
              </marker>
            ))}
          </defs>

          {heads.map((h) => (
            <g key={`${h.label}-${h.x}-${h.y}`}>
              <text x={h.x} y={h.y + 12} fill="rgba(255,255,255,0.5)" fontSize="10" fontWeight="600" letterSpacing="0.06em">
                {h.label.toUpperCase()}
              </text>
              <line x1={h.x} y1={h.y + 18} x2={h.x + h.w} y2={h.y + 18} stroke="rgba(255,255,255,0.08)" />
            </g>
          ))}

          {map.edges.map((e, i) => {
            const a = boxes.get(e.from);
            const b = boxes.get(e.to);
            if (!a || !b) return null;
            if ((a.anytime || b.anytime) && selected !== e.from && selected !== e.to) return null;
            // A method may say the same thing from both ends ("build is usually
            // followed by review", "review comes after build"): one arrow.
            if (e.kind === "next" && solid.has(`${e.from}>${e.to}`)) return null;
            const onPath = !!path && inPath.has(e.from) && inPath.has(e.to);
            const dim = !lit(byId.get(e.from)!) || !lit(byId.get(e.to)!);
            const st = EDGE[e.kind];
            return (
              <path
                key={`${e.from}-${e.to}-${e.kind}-${i}`}
                d={curve(a, b)}
                stroke={onPath ? EDGE.path.stroke : st.stroke}
                strokeDasharray={st.dash}
                strokeWidth={onPath || selected === e.from || selected === e.to ? 1.6 : 1}
                fill="none"
                opacity={dim && !onPath ? 0.15 : 1}
                markerEnd={`url(#${onPath ? EDGE.path.marker : st.marker})`}
              />
            );
          })}

          {map.nodes.map((n) => {
            const p = boxes.get(n.id);
            if (!p) return null;
            const on = selected === n.id;
            return (
              <g
                key={n.id}
                data-testid={`map-node-${n.id}`}
                onClick={() => setSelected(on ? null : n.id)}
                onDoubleClick={() => onOpen(n.id)}
                style={{ cursor: "pointer" }}
                opacity={lit(n) ? 1 : 0.25}
              >
                <title>{n.description ?? n.label}</title>
                <rect
                  x={p.x} y={p.y} width={NODE_W} height={NODE_H} rx="8"
                  fill={on ? "#1a1830" : "#1b1d23"}
                  stroke={on || (path && inPath.has(n.id)) ? "#a78bfa" : "rgba(255,255,255,0.15)"}
                  strokeWidth={on ? 1.5 : 1}
                />
                <text x={p.x + 12} y={p.y + 21} fill={on ? "#ddd6fe" : "rgba(255,255,255,0.85)"} fontSize="12" fontWeight="500">
                  {clip(n.label, n.menuCode ? 17 : 21)}
                </text>
                <text x={p.x + 12} y={p.y + 39} fill="rgba(255,255,255,0.4)" fontSize="10">
                  {n.persona ? clip(`${n.persona.icon ? `${n.persona.icon} ` : ""}${n.persona.name}`, 24) : n.module}
                </text>
                {n.menuCode && (
                  <text x={p.x + NODE_W - (n.required ? 22 : 10)} y={p.y + 20} fill="rgba(255,255,255,0.35)" fontSize="9" textAnchor="end" fontFamily="monospace">
                    {n.menuCode}
                  </text>
                )}
                {n.required && (
                  <text x={p.x + NODE_W - 9} y={p.y + 20} fill="#fcd34d" fontSize="11" textAnchor="end">★<title>required</title></text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      <aside className={`shrink-0 overflow-auto border-t border-white/10 ${node ? "max-h-[45%] p-3" : "px-4 py-2"}`}>
        {!node ? (
          <p className="text-[11px] text-white/35">Select a workflow to see what it does, who runs it, and what it writes — double-click to open it.</p>
        ) : (
          <MapInspector node={node} map={map} byId={byId} onSelect={setSelected} onOpen={onOpen} onClose={() => setSelected(null)} />
        )}
      </aside>
    </div>
  );
}

function MapInspector({ node, map, byId, onSelect, onOpen, onClose }: {
  node: MethodMapNode;
  map: MethodMap;
  byId: Map<string, MethodMapNode>;
  onSelect: (id: string) => void;
  onOpen: (skill: string) => void;
  onClose: () => void;
}) {
  const stage = map.stages.find((s) => s.id === node.stage);
  const before = map.edges.filter((e) => e.kind === "before" && e.to === node.id).map((e) => e.from);
  const next = map.edges.filter((e) => e.from === node.id).map((e) => e.to);
  const after = map.edges.filter((e) => e.kind === "before" && e.from === node.id).map((e) => e.to);
  return (
    <div className="space-y-2 text-[11px]" data-testid="map-inspector">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium text-white">
            {node.label}
            {node.required && <span className="rounded bg-amber-300/15 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-amber-200">Required</span>}
          </div>
          <div className="font-mono text-[10px] text-white/40">{node.id}</div>
        </div>
        <button onClick={() => onOpen(node.id)} className="inline-flex items-center gap-1 rounded bg-violet-500/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-violet-500" data-testid="map-open-workflow">
          <LogIn size={11} /> Open workflow
        </button>
        <button onClick={onClose} className="rounded p-1 text-white/40 hover:bg-white/10 hover:text-white/80" aria-label="Close">
          <X size={12} />
        </button>
      </div>
      {node.description && <p className="leading-snug text-white/70">{node.description}</p>}
      <div className="grid grid-cols-[110px_1fr] items-start gap-x-3 gap-y-1.5 text-white/60">
        <span className="text-white/40">Stage</span>
        <span>{stage?.label ?? node.stage}{stage?.anytime ? " — at any point" : ""}</span>
        <span className="text-white/40">Module</span>
        <span className="font-mono">{node.module}</span>
        <span className="text-white/40">Run by</span>
        <span>
          {node.persona
            ? <>{node.persona.icon} {node.persona.name}{node.persona.title ? <span className="text-white/40"> · {node.persona.title}</span> : null}</>
            : <span className="text-white/30">no persona — run it directly</span>}
        </span>
        {node.menuCode && (<><span className="text-white/40">Menu code</span><span className="font-mono">{node.menuCode}</span></>)}
        {node.outputs && (<><span className="text-white/40">Writes</span><span>{node.outputs}{node.outputLocation ? <span className="text-white/40"> → {node.outputLocation}</span> : null}</span></>)}
        <span className="text-white/40">Comes after</span>
        <Links byId={byId} onSelect={onSelect} ids={before} />
        <span className="text-white/40">Comes before</span>
        <Links byId={byId} onSelect={onSelect} ids={after} />
        <span className="text-white/40">Usually next</span>
        <Links byId={byId} onSelect={onSelect} ids={next.filter((id) => !after.includes(id))} />
      </div>
    </div>
  );
}

function Links({ ids, byId, onSelect }: { ids: string[]; byId: Map<string, MethodMapNode>; onSelect: (id: string) => void }) {
  if (!ids.length) return <span className="text-white/30">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {[...new Set(ids)].map((id) => (
        <button key={id} onClick={() => onSelect(id)} className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/75 hover:bg-white/20">
          {byId.get(id)?.label ?? id}
        </button>
      ))}
    </span>
  );
}

/** Right edge to left edge when b is to the right; otherwise a bow below. */
function curve(a: Box, b: Box): string {
  const ay = a.y + NODE_H / 2, by = b.y + NODE_H / 2;
  if (b.x > a.x + NODE_W / 2) {
    const x1 = a.x + NODE_W, x2 = b.x;
    const c = Math.max(24, (x2 - x1) / 2);
    return `M${x1},${ay} C${x1 + c},${ay} ${x2 - c},${by} ${x2},${by}`;
  }
  const x1 = a.x + NODE_W / 2, x2 = b.x + NODE_W / 2;
  const y1 = a.y + NODE_H, y2 = b.y + NODE_H;
  const low = Math.max(y1, y2) + 18 + Math.abs(x2 - x1) / 12;
  return `M${x1},${y1} C${x1},${low} ${x2},${low} ${x2},${y2}`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function Chip({ on, onClick, title, testId, children }: { on: boolean; onClick: () => void; title?: string; testId?: string; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={title}
      data-testid={testId}
      className={`rounded-full border px-2.5 py-0.5 transition-colors ${on ? "border-violet-400/60 bg-violet-500/25 text-white" : "border-white/10 bg-white/5 text-white/65 hover:bg-white/10"}`}
    >
      {children}
    </button>
  );
}

function Legend({ stroke, dash, label }: { stroke: string; dash?: boolean; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="26" height="8">
        <line x1="0" y1="4" x2="20" y2="4" stroke={stroke} strokeWidth="1.5" strokeDasharray={dash ? "3 2" : undefined} />
        <path d="M20,1 L26,4 L20,7z" fill={stroke} />
      </svg>
      {label}
    </span>
  );
}
