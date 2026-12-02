"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, Hand, Split, TriangleAlert, Users, CornerDownLeft } from "lucide-react";
import type { CustomisationPoint, MethodTopology, TopologySpawn, TopologyStep } from "@/lib/specs/method/types";
import { CustomisePane, type CustomiseTarget } from "./CustomisePane";
import type { ViewHome } from "./MethodMapPanel";

// Inside one of a method's workflows (077): the pack's `topology`, drawn with no
// method-specific code. Steps left to right; on each, where it waits for you
// (✋), what it decides (◇), and the sub-agents it starts (⇉) — the ones that
// run together stacked in one bracket. Routes back between steps are listed
// under the steps with their labels. Every customisable element shows its key;
// with a project chosen, the values are the ones that project runs, and a value
// its overrides changed says where — and the detail pane changes it, through
// the method's own override layer (078, CustomisePane).

const STEP_W = 236;

type Selected = CustomiseTarget | null;

/** The same element in a new topology (after a change), by what names it. */
function reselect(t: MethodTopology, sel: Selected): Selected {
  if (!sel) return null;
  if (sel.kind === "setting") {
    const point = t.settings.find((p) => p.key === sel.point.key);
    return point ? { kind: "setting", point } : null;
  }
  if (sel.kind === "set") return sel;
  const was = sel.spawn;
  const spawn = t.steps.flatMap((s) => s.spawns).find((s) => s.id === was.id && s.point?.key === was.point?.key);
  return spawn ? { kind: "spawn", spawn } : null;
}

const targetKey = (sel: NonNullable<Selected>) =>
  sel.kind === "setting" ? `setting:${sel.point.key}` : sel.kind === "set" ? `set:${sel.key}` : `spawn:${sel.spawn.point?.key ?? ""}:${sel.spawn.id}`;

export function MethodInsidePanel({ methodId, skill, home, branch, conversationId, onBack, onOpen }: {
  methodId: string;
  skill: string;
  /** The project whose values are shown (and changed); null: the shipped ones. */
  home: ViewHome | null;
  branch: string;
  /** The window's conversation: every request names IT, and the server reads
   *  its active branch (005 FR-012) — no request names a branch. */
  conversationId?: string;
  onBack: () => void;
  /** Open another workflow (a nested one, or a route from People). */
  onOpen: (skill: string) => void;
}) {
  const [topology, setTopology] = useState<MethodTopology | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Selected>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const q = new URLSearchParams({ pack: methodId, skill, ...(home ? { store: home.store, ...(home.project ? { project: home.project } : {}) } : {}), ...(conversationId ? { conversationId } : {}) });
        const r = await fetch(`/api/methods/topology?${q}`);
        const d = (await r.json()) as { topology?: MethodTopology | null; error?: string };
        if (!alive) return;
        if (!r.ok) { setError(d.error ?? `Could not load this workflow (HTTP ${r.status}).`); setTopology(null); return; }
        setTopology(d.topology ?? null);
        setError(d.topology ? "" : "This method does not describe the inside of its workflows.");
        setSelected(null);
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    })();
    return () => { alive = false; };
  }, [methodId, skill, home, branch, conversationId]);

  const main = topology?.steps.filter((s) => !s.alternative) ?? [];
  const alternatives = topology?.steps.filter((s) => s.alternative) ?? [];
  const labelOf = (id: string) => topology?.steps.find((s) => s.id === id)?.label ?? id;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="method-inside">
      <div className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[11px]">
        <button onClick={onBack} className="inline-flex items-center gap-1 rounded px-2 py-1 text-white/60 hover:bg-white/10 hover:text-white">
          <ArrowLeft size={12} /> Map
        </button>
        <span className="text-sm font-medium text-white">{topology?.label ?? skill}</span>
        <span className="font-mono text-[10px] text-white/35">{skill}</span>
        {topology?.persona && (
          <span className="text-white/50">· run by {topology.persona.icon} {topology.persona.name}</span>
        )}
      </div>

      {error && <Banner>{error}</Banner>}
      {!!topology?.stale?.length && (
        <Banner>
          <div>Partly out of date — the method describes things this release does not have:</div>
          {topology.stale.map((s) => <div key={s}>· {s}</div>)}
        </Banner>
      )}

      {topology && (
        <div className="min-h-0 flex-1 overflow-auto bg-[#0f1117] p-4">
          {topology.description && <p className="mb-3 max-w-3xl text-[11px] leading-snug text-white/55">{topology.description}</p>}

          <div className="flex items-stretch gap-3">
            {main.map((s, i) => (
              <StepCard key={s.id} step={s} n={i + 1} last={i === main.length - 1} settings={topology.settings} selected={selected} onSelect={setSelected} onOpen={onOpen} />
            ))}
          </div>

          {alternatives.length > 0 && (
            <div className="mt-3 flex items-stretch gap-3">
              {alternatives.map((s) => (
                <StepCard key={s.id} step={s} settings={topology.settings} selected={selected} onSelect={setSelected} onOpen={onOpen} />
              ))}
            </div>
          )}

          {topology.routes.length > 0 && (
            <section className="mt-4 space-y-1">
              <h4 className="text-[10px] font-semibold uppercase tracking-wide text-white/45">Routes</h4>
              {topology.routes.map((r, i) => (
                <div key={`${r.from}-${r.to}-${i}`} className="flex items-center gap-2 text-[11px] text-white/70">
                  <CornerDownLeft size={11} className="shrink-0 text-violet-300/80" />
                  <span className="text-white/85">{labelOf(r.from)}</span>
                  <span className="text-white/35">→</span>
                  <span className="text-white/85">{labelOf(r.to)}</span>
                  <span className="text-white/45">— {r.label}</span>
                </div>
              ))}
            </section>
          )}

          <section className="mt-5 space-y-1.5">
            <h4 className="text-[10px] font-semibold uppercase tracking-wide text-white/45">Settings</h4>
            {topology.settings.length === 0 ? (
              <p className="text-[11px] text-white/35">This workflow has no settings of its own.</p>
            ) : (
              <div className="grid grid-cols-[minmax(180px,260px)_1fr_auto] gap-x-3 gap-y-1 text-[11px]">
                {topology.settings.map((p) => (
                  <button
                    key={p.key}
                    onClick={() => setSelected({ kind: "setting", point: p })}
                    className={`contents text-left ${selected?.kind === "setting" && selected.point.key === p.key ? "[&>*]:text-violet-200" : ""}`}
                  >
                    <span className="truncate font-mono text-white/65">{p.key}</span>
                    <span className="truncate text-white/45">{preview(p.value)}</span>
                    <span>{p.changedIn && <Changed where={p.changedIn} />}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      <aside className={`shrink-0 overflow-auto border-t border-white/10 ${selected ? "max-h-[40%] p-3" : "px-4 py-2"}`}>
        {!selected ? (
          <p className="text-[11px] text-white/35">
            Select a sub-agent or a setting to see its key and the value {home ? "this project runs" : "the method ships"}, and to change it.
          </p>
        ) : (
          <>
            <Detail selected={selected} home={home} />
            <CustomisePane
              key={`${targetKey(selected)}:${home ? `${home.store}/${home.project ?? ""}` : ""}`}
              methodId={methodId}
              skill={skill}
              home={home}
              branch={branch}
              conversationId={conversationId}
              target={selected}
              onApplied={(t) => { setTopology(t); setSelected((sel) => reselect(t, sel)); }}
            />
          </>
        )}
      </aside>
    </div>
  );
}

function StepCard({ step, n, last, settings, selected, onSelect, onOpen }: {
  step: TopologyStep;
  n?: number;
  last?: boolean;
  /** The workflow's settings: a set whose entries are not drawn as sub-agents
   *  (OpenSpec's rules) is empty only when its setting is. */
  settings: CustomisationPoint[];
  selected: Selected;
  onSelect: (s: Selected) => void;
  onOpen: (skill: string) => void;
}) {
  const together = step.spawns.filter((s) => s.together);
  const alone = step.spawns.filter((s) => !s.together);
  const valued = (key: string) => {
    const v = settings.find((p) => p.key === key)?.value;
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "";
  };
  const emptySets = (step.sets ?? []).filter((set) => !step.spawns.some((s) => s.point?.key === set.key) && !valued(set.key));
  const spawn = (s: TopologySpawn) => (
    <SpawnRow key={`${s.point?.key ?? ""}:${s.id}`} spawn={s} on={selected?.kind === "spawn" && selected.spawn === s} onSelect={() => onSelect({ kind: "spawn", spawn: s })} onOpen={onOpen} />
  );
  return (
    <div className="flex items-stretch gap-3">
      <div
        style={{ width: STEP_W }}
        className={`flex shrink-0 flex-col gap-2 rounded-lg border bg-[#1b1d23] p-3 ${step.alternative ? "border-dashed border-white/20" : "border-white/15"}`}
        data-testid={`inside-step-${step.id}`}
      >
        <div>
          <div className="text-[12px] font-medium text-white/90">
            {n !== undefined && <span className="mr-1.5 text-white/40">{n}</span>}
            {step.label}
          </div>
          {step.alternative && <div className="text-[10px] text-white/40">alternative path</div>}
          {step.file && <div className="truncate font-mono text-[9px] text-white/30">{step.file}</div>}
        </div>
        {step.gates.map((g) => (
          <div key={g} className="flex items-start gap-1.5 rounded bg-amber-300/10 px-2 py-1 text-[10px] leading-snug text-amber-100">
            <Hand size={11} className="mt-px shrink-0" /> <span>{g}</span>
          </div>
        ))}
        {together.length > 0 && (
          <div className="rounded border border-violet-400/25 bg-violet-500/[0.06] p-1.5">
            <div className="mb-1 flex items-center gap-1 text-[9px] font-semibold uppercase tracking-wide text-violet-200/70">
              <Users size={10} /> {together.length > 1 ? `${together.length} together` : "sub-agents"}
            </div>
            <div className="space-y-1">{together.map(spawn)}</div>
          </div>
        )}
        {alone.length > 0 && <div className="space-y-1">{alone.map(spawn)}</div>}
        {emptySets.map((set) => (
          <button
            key={set.key}
            onClick={() => onSelect({ kind: "set", key: set.key, keyed: set.keyed, detail: set.detail })}
            className="rounded border border-dashed border-white/15 px-2 py-1 text-left text-[10px] text-white/40 hover:border-white/30"
          >
            none yet · <span className="font-mono">{set.key}</span>
            {set.detail && <div className="text-white/30">{set.detail}</div>}
          </button>
        ))}
        {(step.sets ?? []).filter((set) => !emptySets.includes(set)).map((set) => (
          <button
            key={set.key}
            onClick={() => onSelect({ kind: "set", key: set.key, keyed: set.keyed, detail: set.detail })}
            className="self-start text-[10px] text-violet-300/80 hover:underline"
            data-testid={`inside-add-${set.key}`}
          >
            + add to {set.key.replace(/^\w+\./, "")}
          </button>
        ))}
        {step.decision && (
          <div className="mt-auto flex items-start gap-1.5 text-[10px] leading-snug text-sky-100/80">
            <Split size={11} className="mt-px shrink-0" /> <span>{step.decision}</span>
          </div>
        )}
      </div>
      {n !== undefined && !last && <div className="self-center text-white/25">→</div>}
    </div>
  );
}

function SpawnRow({ spawn, on, onSelect, onOpen }: { spawn: TopologySpawn; on: boolean; onSelect: () => void; onOpen: (skill: string) => void }) {
  return (
    <div
      onClick={onSelect}
      className={`cursor-pointer rounded px-1.5 py-1 text-[10px] transition-colors ${on ? "bg-violet-500/25" : "hover:bg-white/5"}`}
      data-testid={`inside-spawn-${spawn.id}`}
    >
      <div className="flex items-center gap-1.5">
        <span className={`min-w-0 flex-1 truncate ${spawn.disabled ? "text-white/35 line-through" : "text-white/85"}`}>⇉ {spawn.label}</span>
        {spawn.disabled && <span className="shrink-0 text-[9px] text-white/40">disabled</span>}
        {spawn.changedIn && <Changed where={spawn.changedIn} />}
      </div>
      {spawn.detail && <div className="truncate text-white/40">{spawn.detail}</div>}
      {spawn.when && <div className="truncate text-white/40">when {spawn.when}</div>}
      {spawn.opens && (
        <button onClick={(e) => { e.stopPropagation(); onOpen(spawn.opens!); }} className="mt-0.5 text-violet-300 hover:underline">
          open {spawn.opens} →
        </button>
      )}
    </div>
  );
}

function Detail({ selected, home }: { selected: NonNullable<Selected>; home: ViewHome | null }) {
  if (selected.kind === "set") {
    return (
      <div className="mb-2 text-sm font-medium text-white" data-testid="inside-detail">
        Add to <span className="font-mono text-[12px]">{selected.key}</span>
      </div>
    );
  }
  const point = selected.kind === "spawn" ? selected.spawn.point : { key: selected.point.key };
  const changed = selected.kind === "spawn" ? selected.spawn.changedIn : selected.point.changedIn;
  return (
    <div className="space-y-2 text-[11px]" data-testid="inside-detail">
      <div className="text-sm font-medium text-white">
        {selected.kind === "spawn" ? selected.spawn.label : selected.point.key}
      </div>
      <div className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 text-white/60">
        {selected.kind === "spawn" && selected.spawn.detail && (<><span className="text-white/40">What</span><span>{selected.spawn.detail}</span></>)}
        {selected.kind === "spawn" && (<><span className="text-white/40">Runs</span><span>{selected.spawn.together ? "together with the others in its bracket" : "on its own"}{selected.spawn.disabled ? " — disabled" : ""}</span></>)}
        <span className="text-white/40">Customise at</span>
        <span className="font-mono">
          {point ? `${point.key}${point.entry ? ` ["${point.entry}"]` : ""}` : "— described by the method; not a setting"}
        </span>
        {changed && (<><span className="text-white/40">Changed</span><span><Changed where={changed} /> {changed === "user" ? "in your personal overrides" : "in this project's overrides"}</span></>)}
        {selected.kind === "setting" && (
          <>
            <span className="text-white/40">{home ? "This project runs" : "Shipped value"}</span>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 font-mono text-[10px] text-white/75">{full(selected.point.value)}</pre>
          </>
        )}
      </div>
    </div>
  );
}

function Changed({ where }: { where: "project" | "user" }) {
  return (
    <span className="shrink-0 rounded bg-sky-400/15 px-1.5 py-[1px] text-[9px] text-sky-200" title={where === "user" ? "changed in your personal overrides" : "changed in this project's overrides"}>
      {where === "user" ? "just me" : "this project"}
    </span>
  );
}

function Banner({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-start gap-2 border-b border-amber-400/20 bg-amber-400/10 px-4 py-2 text-[11px] text-amber-100">
      <TriangleAlert size={12} className="mt-0.5 shrink-0" />
      <div>{children}</div>
    </div>
  );
}

function preview(v: unknown): string {
  if (v === "" || v === undefined || v === null) return "—";
  if (Array.isArray(v)) return v.length === 0 ? "none" : `${v.length} entr${v.length === 1 ? "y" : "ies"}`;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  const line = s.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

const full = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
