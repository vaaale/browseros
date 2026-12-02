"use client";

import { useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { ViewHome } from "./MethodMapPanel";
import type { CustomisationPoint, CustomiseEdit, CustomiseResult, CustomiseScope, MethodTopology, TopologySpawn } from "@/lib/specs/method/types";

// Changing what the inside view shows (078) — through the method's OWN override
// layer, the project's or just the user's. Every change is first a preview of
// the override file's diff (as BMAD's own bmad-customize shows one); only Save
// writes. What the method's merge cannot express comes back refused, with why.

export type CustomiseTarget =
  | { kind: "spawn"; spawn: TopologySpawn }
  | { kind: "setting"; point: CustomisationPoint }
  | { kind: "set"; key: string; keyed?: string; detail?: string };

const FIELD = "rounded border border-white/10 bg-black/30 px-2 py-1 text-[11px] outline-none focus:border-white/30";
const BUTTON = "rounded bg-white/10 px-2.5 py-1 text-[11px] text-white/85 hover:bg-white/20 disabled:opacity-40";

export function CustomisePane({ methodId, skill, home, branch, conversationId, target, onApplied }: {
  methodId: string;
  skill: string;
  home: ViewHome | null;
  /** Customisations are written on the conversation's feature branch (079). */
  branch: string;
  /** The window's conversation: every request names IT, and the server reads
   *  its active branch (005 FR-012) — no request names a branch. */
  conversationId?: string;
  target: CustomiseTarget;
  onApplied: (topology: MethodTopology) => void;
}) {
  const [scope, setScope] = useState<CustomiseScope>("project");
  const [pending, setPending] = useState<{ edit: CustomiseEdit; preview: CustomiseResult } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (!home) {
    return <p className="text-[11px] text-white/40">To change it, choose a project under <b>Values</b> — customisations are written into its repository.</p>;
  }
  if (!branch) {
    return <p className="text-[11px] text-white/40">To change it, choose a feature branch for this conversation — customisations are written on it, like every change to the project.</p>;
  }
  const name = home.project ? `${home.store}/${home.project}` : home.store;

  const send = async (edit: CustomiseEdit, dryRun: boolean): Promise<CustomiseResult | null> => {
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/methods/customize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pack: methodId, store: home.store, ...(home.project ? { project: home.project } : {}), ...(conversationId ? { conversationId } : {}), skill, scope, edit, dryRun }),
      });
      const d = (await r.json()) as CustomiseResult & { error?: string };
      if (!r.ok) { setError(d.error ?? `HTTP ${r.status}`); return null; }
      return d;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const propose = async (edit: CustomiseEdit) => {
    const preview = await send(edit, true);
    setPending(preview ? { edit, preview } : null);
  };

  const save = async () => {
    if (!pending) return;
    const done = await send(pending.edit, false);
    if (done) {
      setPending(null);
      onApplied(done.topology);
    }
  };

  return (
    <div className="space-y-2 border-t border-white/10 pt-2" data-testid="customise-pane">
      <div className="flex items-center gap-3 text-[11px] text-white/60">
        <span className="text-white/40">Change it for</span>
        {(["project", "user"] as const).map((s) => (
          <label key={s} className="inline-flex items-center gap-1">
            <input type="radio" checked={scope === s} onChange={() => { setScope(s); setPending(null); }} className="accent-violet-400" />
            {s === "project" ? `this project (${name}, committed)` : "just me (not committed)"}
          </label>
        ))}
      </div>

      {!pending && <Controls target={target} busy={busy} onEdit={(e) => void propose(e)} />}

      {error && (
        <div className="flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      )}

      {pending && (
        <div className="space-y-1.5" data-testid="customise-preview">
          <div className="text-[10px] text-white/45">
            {pending.preview.after ? (pending.preview.before ? "Changes" : "Creates") : "Removes"} <span className="font-mono">{pending.preview.file}</span>
          </div>
          <Diff before={pending.preview.before} after={pending.preview.after} />
          {pending.preview.notes?.map((n) => <div key={n} className="text-[10px] text-amber-200">{n}</div>)}
          <div className="flex gap-2">
            <button onClick={() => void save()} disabled={busy} className="rounded bg-violet-500/80 px-3 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-40" data-testid="customise-save">
              {busy ? "Saving…" : "Save"}
            </button>
            <button onClick={() => setPending(null)} disabled={busy} className={BUTTON}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Controls({ target, busy, onEdit }: { target: CustomiseTarget; busy: boolean; onEdit: (e: CustomiseEdit) => void }) {
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [entry, setEntry] = useState({ id: "", name: "", instruction: "" });

  if (target.kind === "spawn") {
    const p = target.spawn.point;
    if (!p) return <p className="text-[11px] text-white/40">The method describes this; it is not a setting.</p>;
    if (p.entry) {
      return (
        <div className="flex gap-2">
          {target.spawn.disabled ? (
            <button className={BUTTON} disabled={busy} onClick={() => onEdit({ op: "enable", key: p.key, entry: p.entry! })}>Enable</button>
          ) : (
            <button className={BUTTON} disabled={busy} onClick={() => onEdit({ op: "disable", key: p.key, entry: p.entry! })} data-testid="customise-disable">Disable</button>
          )}
        </div>
      );
    }
    if (p.value !== undefined) {
      return <button className={BUTTON} disabled={busy} onClick={() => onEdit({ op: "remove", key: p.key, value: p.value! })}>Remove</button>;
    }
    return <p className="text-[11px] text-white/40">Change it under Settings: <span className="font-mono">{p.key}</span>.</p>;
  }

  if (target.kind === "set") {
    if (target.keyed) {
      const field = target.keyed;
      return (
        <div className="grid grid-cols-[90px_1fr] items-start gap-1.5 text-[11px]">
          <span className="pt-1 text-white/45">{field}</span>
          <input value={entry.id} onChange={(e) => setEntry({ ...entry, id: e.target.value })} className={FIELD} placeholder="security" />
          <span className="pt-1 text-white/45">name</span>
          <input value={entry.name} onChange={(e) => setEntry({ ...entry, name: e.target.value })} className={FIELD} placeholder="Security reviewer" />
          <span className="pt-1 text-white/45">instruction</span>
          <textarea value={entry.instruction} onChange={(e) => setEntry({ ...entry, instruction: e.target.value })} rows={4} className={FIELD} />
          <span />
          <button
            className={`${BUTTON} justify-self-start`}
            disabled={busy || !entry.id.trim() || !entry.instruction.trim()}
            onClick={() => onEdit({ op: "upsert", key: target.key, entry: { [field]: entry.id.trim(), ...(entry.name.trim() ? { name: entry.name.trim() } : {}), instruction: entry.instruction } })}
          >
            Add
          </button>
        </div>
      );
    }
    // What an entry may be is the method's to say (the set's `detail`).
    return <AddText busy={busy} placeholder={target.detail ?? "Add an entry"} onAdd={(v) => onEdit({ op: "append", key: target.key, value: v })} text={text} setText={setText} />;
  }

  const p = target.point;
  const reset = p.changedIn && (
    <button className={BUTTON} disabled={busy} onClick={() => onEdit({ op: "reset", key: p.key })}>Reset to what ships</button>
  );
  if (p.kind === "scalar") {
    const current = draft ?? String(p.value ?? "");
    // A scalar may be paragraphs (OpenSpec's project context): a box that grows
    // with its lines, one line for a short value.
    const rows = Math.min(8, Math.max(1, current.split("\n").length));
    return (
      <div className="flex flex-wrap items-start gap-2">
        <textarea value={current} onChange={(e) => setDraft(e.target.value)} rows={rows} className={`${FIELD} min-w-[320px] flex-1 resize-y`} />
        <button className={BUTTON} disabled={busy || current === String(p.value ?? "")} onClick={() => onEdit({ op: "set", key: p.key, value: current })}>Set</button>
        {reset}
      </div>
    );
  }
  if (p.kind === "list") {
    const values = Array.isArray(p.value) ? (p.value as unknown[]).map(String) : [];
    return (
      <div className="space-y-1.5">
        {values.map((v) => (
          <div key={v} className="flex items-start gap-2 text-[11px]">
            <span className="min-w-0 flex-1 whitespace-pre-wrap text-white/70">{v}</span>
            <button className="shrink-0 text-white/40 hover:text-white/80" disabled={busy} title="Remove" onClick={() => onEdit({ op: "remove", key: p.key, value: v })}>✕</button>
          </div>
        ))}
        <AddText busy={busy} placeholder="Add an entry" onAdd={(v) => onEdit({ op: "append", key: p.key, value: v })} text={text} setText={setText} />
        {reset}
      </div>
    );
  }
  return <div className="flex gap-2">{reset || <p className="text-[11px] text-white/40">A list of named entries — change it with the method&apos;s own customise workflow.</p>}</div>;
}

function AddText({ busy, placeholder, onAdd, text, setText }: { busy: boolean; placeholder: string; onAdd: (v: string) => void; text: string; setText: (v: string) => void }) {
  return (
    <div className="flex gap-2">
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} className={`${FIELD} min-w-[320px] flex-1`} />
      <button className={BUTTON} disabled={busy || !text.trim()} onClick={() => onAdd(text.trim())}>Add</button>
    </div>
  );
}

/** Lines only in `before` (−) and only in `after` (+), in order; enough for a
 *  sparse override file of a few lines. */
export function Diff({ before, after }: { before: string; after: string }) {
  const a = before.split("\n").filter((l, i, all) => l || i < all.length - 1);
  const b = after.split("\n").filter((l, i, all) => l || i < all.length - 1);
  const inA = new Set(a);
  const inB = new Set(b);
  const rows = [
    ...a.map((l) => ({ l, k: inB.has(l) ? " " : "-" })),
    ...b.filter((l) => !inA.has(l)).map((l) => ({ l, k: "+" })),
  ];
  return (
    <pre className="max-h-56 overflow-auto rounded bg-black/40 p-2 font-mono text-[10px] leading-snug">
      {rows.length === 0 ? <span className="text-white/35">(empty)</span> : rows.map((r, i) => (
        <div key={i} className={r.k === "+" ? "text-emerald-300" : r.k === "-" ? "text-rose-300" : "text-white/45"}>{r.k} {r.l}</div>
      ))}
    </pre>
  );
}
