"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, GitFork, TriangleAlert, X } from "lucide-react";
import { Diff } from "./CustomisePane";

// The workflows a method keeps in each project (085) — OpenSpec's schemas,
// forked into the repository, selected in its config, and edited there, where
// its own CLI finds them. Every change is previewed (each file, before and
// after) and written only on Save, on the conversation's feature branch,
// through the store's gate. What the method cannot express comes back refused,
// with why.

interface Home { store: string; project?: string; projectRoot: string; installed: boolean }
interface Step { id: string; label?: string; requires: string[] }
interface Workflow { name: string; where: "project" | "method"; selected: boolean; description?: string; steps?: Step[] }
interface Write { files: { file: string; before: string; after: string }[]; notes?: string[] }
type Op =
  | { op: "addPhase"; id: string; label?: string; after?: string }
  | { op: "removePhase"; id: string }
  | { op: "renamePhase"; id: string; to?: string; label?: string }
  | { op: "movePhase"; id: string; after: string | null }
  | { op: "setRequires"; id: string; requires: string[] };
type Action = { kind: "fork"; from: string; name: string } | { kind: "select"; name: string } | { kind: "edit"; name: string; op: Op };

const BUTTON = "rounded bg-white/10 px-2 py-0.5 text-[11px] text-white/85 hover:bg-white/20 disabled:opacity-40";
const homeKey = (h: Home) => `${h.store}/${h.project ?? ""}`;

/** `conversationId`: the window's conversation — every request names IT, and
 *  the server reads its active branch (005 FR-012). `branch` gates the controls. */
export function MethodHomeWorkflowsPanel({ methodId, label, branch = "", conversationId }: { methodId: string; label: string; branch?: string; conversationId?: string }) {
  const [homes, setHomes] = useState<Home[] | null>(null);
  const [home, setHome] = useState<Home | null>(null);
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [pending, setPending] = useState<{ action: Action; preview: Write } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await fetch(`/api/methods/setup?pack=${encodeURIComponent(methodId)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`);
      const d = (await r.json()) as { homes?: Home[]; error?: string };
      if (!alive) return;
      if (!r.ok) { setError(d.error ?? `Could not list the projects (HTTP ${r.status}).`); return; }
      const installed = (d.homes ?? []).filter((h) => h.installed);
      setHomes(installed);
      setHome((cur) => cur ?? installed[0] ?? null);
    })().catch((err: Error) => alive && setError(err.message));
    return () => { alive = false; };
  }, [methodId, branch, conversationId]);

  const load = useCallback(async () => {
    if (!home) return;
    const q = new URLSearchParams({ pack: methodId, store: home.store, ...(home.project ? { project: home.project } : {}), ...(conversationId ? { conversationId } : {}) });
    try {
      const r = await fetch(`/api/methods/home-workflows?${q}`);
      const d = (await r.json()) as { workflows?: Workflow[]; error?: string };
      if (!r.ok) { setError(d.error ?? `Could not list the ${label.toLowerCase()} (HTTP ${r.status}).`); return; }
      setWorkflows(d.workflows ?? []);
      setError("");
    } catch (err) {
      setError((err as Error).message);
    }
  }, [home, methodId, conversationId, label]);

  // Again when the conversation's branch changes: the server answers for it.
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load, branch]);

  const send = async (action: Action, dryRun: boolean): Promise<Write | null> => {
    if (!home) return null;
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/methods/home-workflows", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pack: methodId, store: home.store, ...(home.project ? { project: home.project } : {}), ...(conversationId ? { conversationId } : {}), action, dryRun }),
      });
      const d = (await r.json()) as Write & { error?: string };
      if (!r.ok) { setError(d.error ?? `HTTP ${r.status}`); return null; }
      return d;
    } catch (err) {
      setError((err as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const propose = async (action: Action) => {
    const preview = await send(action, true);
    setPending(preview ? { action, preview } : null);
  };

  const save = async () => {
    if (!pending) return;
    if (await send(pending.action, false)) {
      if (pending.action.kind === "fork") setEditing(pending.action.name);
      setPending(null);
      await load();
    }
  };

  if (homes === null) return <div className="p-4 text-[11px] text-white/40">{error || "Loading…"}</div>;
  if (homes.length === 0) {
    return (
      <div className="p-4 text-[11px] text-white/45">
        No project uses this method with its files installed yet. Install them for a project under <b>Setup</b>, then fork its {label.toLowerCase()} here.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4 text-[11px]" data-testid="home-workflows">
      <div className="flex items-center gap-2 text-white/60">
        <span>{label} in</span>
        <select
          value={home ? homeKey(home) : ""}
          onChange={(e) => { setHome(homes.find((h) => homeKey(h) === e.target.value) ?? null); setPending(null); setEditing(null); }}
          className="rounded border border-white/10 bg-black/30 px-1.5 py-1 text-[11px]"
        >
          {homes.map((h) => (
            <option key={homeKey(h)} value={homeKey(h)}>{h.project ? `${h.store}/${h.project}` : h.store}</option>
          ))}
        </select>
      </div>
      <p className="text-white/40">
        A fork is a copy in this project, committed with it. The method&apos;s own stay as they ship. Changes are written on the
        conversation&apos;s feature branch{branch ? "" : " — choose one to make any"}.
      </p>

      {error && (
        <div className="flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-2 py-1.5 text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      )}

      <div className="space-y-1.5">
        {(workflows ?? []).map((w) => (
          <div key={`${w.where}:${w.name}`} className="rounded border border-white/10 bg-white/[0.03] p-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-white/85">{w.name}</span>
              <span className="rounded bg-white/10 px-1 text-[9px] text-white/50">{w.where === "project" ? "this project" : "ships with the method"}</span>
              {w.selected && <span className="rounded bg-emerald-500/20 px-1 text-[9px] text-emerald-200">in use</span>}
              <span className="ml-auto flex gap-1.5">
                <button
                  className={BUTTON}
                  disabled={busy || !branch}
                  onClick={() => {
                    const name = window.prompt(`Name for the fork of "${w.name}" (lowercase letters, digits and dashes):`, `${w.name}-custom`)?.trim();
                    if (name) void propose({ kind: "fork", from: w.name, name });
                  }}
                >
                  <GitFork size={10} className="mr-1 inline" />Fork
                </button>
                {!w.selected && (
                  <button className={BUTTON} disabled={busy || !branch} onClick={() => void propose({ kind: "select", name: w.name })}>
                    Use in this project
                  </button>
                )}
                {w.where === "project" && (
                  <button className={BUTTON} onClick={() => setEditing(editing === w.name ? null : w.name)}>
                    {editing === w.name ? "Done" : "Edit"}
                  </button>
                )}
              </span>
            </div>
            {w.description && <div className="mt-0.5 text-white/40">{w.description}</div>}
            {editing === w.name && w.steps && (
              <StepsEditor steps={w.steps} busy={busy || !branch} onOp={(op) => void propose({ kind: "edit", name: w.name, op })} />
            )}
          </div>
        ))}
      </div>

      {pending && (
        <div className="space-y-1.5 rounded border border-violet-400/30 bg-violet-500/5 p-2" data-testid="home-workflows-preview">
          {pending.preview.files.map((f) => (
            <div key={f.file} className="space-y-1">
              <div className="text-[10px] text-white/45">
                {f.after ? (f.before ? "Changes" : "Creates") : "Removes"} <span className="font-mono">{f.file}</span>
              </div>
              <Diff before={f.before} after={f.after} />
            </div>
          ))}
          {pending.preview.notes?.map((n) => <div key={n} className="text-[10px] text-amber-200">{n}</div>)}
          <div className="flex gap-2">
            <button onClick={() => void save()} disabled={busy} className="rounded bg-violet-500/80 px-3 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-40">
              {busy ? "Saving…" : "Save"}
            </button>
            <button onClick={() => setPending(null)} disabled={busy} className={BUTTON}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** A fork's steps, in order, with what each requires. Each control proposes one
 *  change; the panel previews it before anything is written. */
function StepsEditor({ steps, busy, onOp }: { steps: Step[]; busy: boolean; onOp: (op: Op) => void }) {
  return (
    <div className="mt-2 space-y-1 border-t border-white/10 pt-2">
      {steps.map((s, i) => (
        <div key={s.id} className="flex flex-wrap items-center gap-1.5">
          <span className="w-28 truncate font-mono text-white/80" title={s.label}>{s.id}</span>
          <button className="text-white/40 hover:text-white/80 disabled:opacity-30" disabled={busy || i === 0} title="Move up" onClick={() => onOp({ op: "movePhase", id: s.id, after: i >= 2 ? steps[i - 2].id : null })}>
            <ArrowUp size={11} />
          </button>
          <button className="text-white/40 hover:text-white/80 disabled:opacity-30" disabled={busy || i === steps.length - 1} title="Move down" onClick={() => onOp({ op: "movePhase", id: s.id, after: steps[i + 1].id })}>
            <ArrowDown size={11} />
          </button>
          <span className="text-white/35">requires</span>
          {steps.filter((o) => o.id !== s.id).map((o) => {
            const on = s.requires.includes(o.id);
            return (
              <button
                key={o.id}
                disabled={busy}
                onClick={() => onOp({ op: "setRequires", id: s.id, requires: on ? s.requires.filter((r) => r !== o.id) : [...s.requires, o.id] })}
                className={`rounded px-1 font-mono text-[10px] ${on ? "bg-violet-500/30 text-violet-100" : "bg-white/5 text-white/35 hover:text-white/70"}`}
              >
                {o.id}
              </button>
            );
          })}
          <span className="ml-auto flex gap-1.5">
            <button
              className={BUTTON}
              disabled={busy}
              onClick={() => {
                const to = window.prompt(`Rename "${s.id}" to:`, s.id)?.trim();
                if (to && to !== s.id) onOp({ op: "renamePhase", id: s.id, to });
              }}
            >
              Rename
            </button>
            <button className="text-rose-300/70 hover:text-rose-200 disabled:opacity-30" disabled={busy} title="Remove" onClick={() => onOp({ op: "removePhase", id: s.id })}>
              <X size={12} />
            </button>
          </span>
        </div>
      ))}
      <button
        className={BUTTON}
        disabled={busy}
        onClick={() => {
          const id = window.prompt("New step id (lowercase letters, digits and dashes):", "")?.trim();
          if (id) onOp({ op: "addPhase", id, ...(steps.length ? { after: steps[steps.length - 1].id } : {}) });
        }}
      >
        Add a step
      </button>
    </div>
  );
}
