"use client";

import { useCallback, useEffect, useState } from "react";
import { TriangleAlert, Download } from "lucide-react";
import { closeSelection, impliedBy, isDefaultModule } from "@/lib/specs/method/types";

// A method's SETUP (075): its modules (checkbox cards — the install picker's
// and the Settings grids' shape), each selected module's own install questions
// (label/field grid, style guide §4; radios as the scheduler renders them),
// and the homes it governs — a user-specs Project, a registered repository,
// an item (079) — with whether its runtime is there. Binding installs it;
// installing here repairs a home, on the conversation's feature branch.

interface Module { id: string; label?: string; description?: string; default?: boolean; required?: boolean; implies?: string[] }
interface Question {
  key: string;
  prompt: string;
  type: "text" | "longtext" | "single" | "multi";
  options?: { value: string; label: string }[];
  default?: unknown;
  scope: "team" | "user";
}
interface Home { store: string; project?: string; projectRoot: string; installed: boolean; writable: boolean; blocked?: string }
interface Setup {
  modules: { code: string; label?: string; questions: Question[] }[];
  answers: { team: Record<string, unknown>; user: Record<string, unknown> };
  homes: Home[];
  /** Whether the method installs anything into a project (081 D6). */
  runtime: boolean;
  notRefreshed?: { store: string; project?: string; why: string }[];
}

const homeName = (h: { store: string; project?: string }) => (h.project ? `${h.store}/${h.project}` : h.store);

const FIELD = "rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30";

/** `conversationId`: the window's conversation — every request names IT, and
 *  the server reads its active branch (005 FR-012). `branch` is only shown. */
export function MethodSetupPanel({ methodId, label, branch = "", conversationId }: { methodId: string; label: string; branch?: string; conversationId?: string }) {
  const [declared, setDeclared] = useState<Module[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [answers, setAnswers] = useState<Setup["answers"]>({ team: {}, user: {} });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const [m, s] = await Promise.all([
      fetch(`/api/methods/modules?pack=${encodeURIComponent(methodId)}`),
      fetch(`/api/methods/setup?pack=${encodeURIComponent(methodId)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`),
    ]);
    const md = (await m.json()) as { declared?: Module[]; selected?: string[]; error?: string };
    const sd = (await s.json()) as Setup & { error?: string };
    if (!m.ok || !s.ok) {
      setError(md.error ?? sd.error ?? "Could not load the method's setup.");
      return;
    }
    setDeclared(md.declared ?? []);
    setSelected(md.selected ?? []);
    setSetup(sd);
    setAnswers(sd.answers);
  }, [methodId, conversationId]);

  // Again when the conversation's branch changes: the server answers for it.
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load, branch]);

  const post = async (url: string, body: unknown) => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = (await r.json()) as { error?: string; blocked?: string } & Record<string, unknown>;
    if (!r.ok) throw new Error(d.error ?? d.blocked ?? `HTTP ${r.status}`);
    return d;
  };

  const save = async () => {
    setBusy("save");
    setError("");
    setSaved("");
    try {
      const b = conversationId ? { conversationId } : {};
      const m = (await post("/api/methods/modules", { pack: methodId, modules: selected, ...b })) as { notRefreshed?: Setup["notRefreshed"] };
      const sd = (await post("/api/methods/setup", { pack: methodId, answers, ...b })) as { notRefreshed?: Setup["notRefreshed"] };
      const missed = [...(m.notRefreshed ?? []), ...(sd.notRefreshed ?? [])];
      setSaved(
        missed.length
          ? `Saved. Not updated (${[...new Set(missed.map(homeName))].join(", ")}): ${missed[0].why}`
          : "Saved. Projects with the runtime installed were updated.",
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const install = async (h: Home) => {
    setBusy(`install:${homeName(h)}`);
    setError("");
    try {
      await post("/api/methods/setup", { pack: methodId, op: "install-runtime", store: h.store, ...(h.project ? { project: h.project } : {}), ...(conversationId ? { conversationId } : {}) });
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const valueOf = (q: Question) => answers[q.scope][q.key] ?? q.default ?? (q.type === "multi" ? [] : "");
  const set = (q: Question, v: unknown) => setAnswers((a) => ({ ...a, [q.scope]: { ...a[q.scope], [q.key]: v } }));

  if (!setup) return <div className="p-4 text-[11px] text-white/40">{error || "Loading…"}</div>;
  // What the stored selection will be: required modules, and what a selected one brings (083).
  const chosen = new Set(closeSelection(declared, selected));

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
      {error && (
        <div className="flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {declared.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Modules</h3>
          <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
            {declared.map((m) => (
              <label key={m.id} className={`flex flex-col items-start rounded-md border border-white/10 bg-white/5 p-2 transition-colors ${m.required ? "" : "cursor-pointer hover:border-white/20 hover:bg-white/10"}`}>
                <div className="mb-1 flex w-full items-center">
                  <input
                    type="checkbox"
                    checked={chosen.has(m.id)}
                    disabled={m.required === true || impliedBy(declared, chosen, m.id).length > 0}
                    onChange={() => setSelected((s) => (s.includes(m.id) ? s.filter((x) => x !== m.id) : [...s, m.id]))}
                    className="mr-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500 disabled:cursor-default"
                  />
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white">{m.label ?? m.id}</span>
                  {m.required ? (
                    <span className="shrink-0 rounded bg-white/10 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-white/50">Required</span>
                  ) : impliedBy(declared, chosen, m.id).length ? (
                    <span className="shrink-0 text-[10px] text-white/35">with {impliedBy(declared, chosen, m.id).map((x) => x.label ?? x.id).join(", ")}</span>
                  ) : isDefaultModule(m) ? (
                    <span className="shrink-0 text-[10px] text-white/35">default</span>
                  ) : null}
                </div>
                <span className="block text-[10px] leading-snug text-white/50">{m.description || m.id}</span>
              </label>
            ))}
          </div>
        </section>
      )}

      {setup.modules
        .filter((m) => m.code === "core" || chosen.has(m.code) || !declared.some((d) => d.id === m.code))
        .filter((m) => m.questions.length > 0)
        .map((m) => (
          <section key={m.code} className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Settings — {m.label ?? m.code}</h3>
            <div className="grid grid-cols-[200px_1fr] items-start gap-2">
              {m.questions.map((q) => (
                <QuestionRow key={`${m.code}:${q.key}`} q={q} value={valueOf(q)} onChange={(v) => set(q, v)} />
              ))}
            </div>
          </section>
        ))}

      <div className="flex items-center gap-2">
        <button onClick={() => void save()} disabled={!!busy} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
          {busy === "save" ? "Saving…" : "Save"}
        </button>
        {saved && <span className="text-[10px] text-white/45">{saved}</span>}
      </div>

      <section className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Projects using {label}</h3>
        {setup.homes.length === 0 ? (
          <p className="text-[11px] text-white/40">
            Nothing is bound to {label} yet.{setup.runtime ? " Binding a store or Project to it installs its runtime there." : ""}
          </p>
        ) : (
          setup.homes.map((h) => (
            <div key={homeName(h)} className="flex items-center gap-2 rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60" data-testid={`setup-home-${homeName(h)}`}>
              <span className="font-mono text-white/75">{homeName(h)}</span>
              <span className="truncate text-white/35">{h.projectRoot}</span>
              <span className="ml-auto shrink-0">
                {!setup.runtime ? (
                  <span className="text-[10px] text-white/35">nothing to install</span>
                ) : h.blocked ? (
                  <span className="text-amber-200">{h.blocked}</span>
                ) : h.installed ? (
                  <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">runtime installed</span>
                ) : !h.writable ? (
                  <span className="text-amber-200" title="The runtime is written on a feature branch, like every change to this store">
                    not installed — choose a feature branch to install it
                  </span>
                ) : (
                  <button
                    onClick={() => void install(h)}
                    disabled={!!busy}
                    title={`Writes the method's runtime into ${h.projectRoot} on ${branch}`}
                    className="inline-flex items-center gap-1 rounded bg-violet-500/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-40"
                  >
                    <Download size={11} /> {busy === `install:${homeName(h)}` ? "Installing…" : "Install"}
                  </button>
                )}
              </span>
            </div>
          ))
        )}
      </section>
    </div>
  );
}

function QuestionRow({ q, value, onChange }: { q: Question; value: unknown; onChange: (v: unknown) => void }) {
  return (
    <>
      <label className="pt-1.5 text-xs text-white/60">
        {q.prompt}
        {q.scope === "user" && <span className="text-[10px] text-white/35"> · just you</span>}
      </label>
      {q.type === "single" && q.options ? (
        <div className="flex flex-col gap-1 pt-1 text-xs text-white/80">
          {q.options.map((o) => (
            <label key={o.value} className="flex items-center gap-1.5">
              <input type="radio" checked={value === o.value} onChange={() => onChange(o.value)} className="accent-violet-400" /> {o.label}
            </label>
          ))}
        </div>
      ) : q.type === "multi" && q.options ? (
        <div className="flex flex-col gap-1 pt-1 text-xs text-white/80">
          {q.options.map((o) => {
            const list = Array.isArray(value) ? (value as string[]) : [];
            return (
              <label key={o.value} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={list.includes(o.value)}
                  onChange={() => onChange(list.includes(o.value) ? list.filter((x) => x !== o.value) : [...list, o.value])}
                  className="h-3.5 w-3.5 accent-violet-500"
                />
                {o.label}
              </label>
            );
          })}
        </div>
      ) : q.type === "longtext" ? (
        <textarea value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} rows={5} className={`${FIELD} resize-y`} />
      ) : (
        <input value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} className={FIELD} />
      )}
    </>
  );
}
