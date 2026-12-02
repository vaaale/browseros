"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, TriangleAlert } from "lucide-react";
import type { MethodPerson } from "@/lib/specs/method/types";
import type { ViewHome } from "./MethodMapPanel";

// A method's people (077): each persona, who they are, and what they run — the
// pack's `people`, drawn with no method-specific code. A menu item that names a
// workflow opens it.

export function MethodPeoplePanel({ methodId, home, branch, conversationId, onBack, onOpen }: {
  methodId: string;
  home: ViewHome | null;
  branch: string;
  /** The window's conversation: every request names IT, and the server reads
   *  its active branch (005 FR-012) — no request names a branch. */
  conversationId?: string;
  onBack: () => void;
  onOpen: (skill: string) => void;
}) {
  const [people, setPeople] = useState<MethodPerson[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const q = new URLSearchParams({ pack: methodId, ...(home ? { store: home.store, ...(home.project ? { project: home.project } : {}) } : {}), ...(conversationId ? { conversationId } : {}) });
        const r = await fetch(`/api/methods/people?${q}`);
        const d = (await r.json()) as { people?: MethodPerson[] | null; error?: string };
        if (!alive) return;
        if (!r.ok) { setError(d.error ?? `Could not load the people (HTTP ${r.status}).`); return; }
        setPeople(d.people ?? null);
        setError(d.people ? "" : "This method does not describe its people.");
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    })();
    return () => { alive = false; };
  }, [methodId, home, branch, conversationId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="method-people">
      <div className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[11px]">
        <button onClick={onBack} className="inline-flex items-center gap-1 rounded px-2 py-1 text-white/60 hover:bg-white/10 hover:text-white">
          <ArrowLeft size={12} /> Map
        </button>
        <span className="text-sm font-medium text-white">People</span>
        <span className="text-white/40">who runs what</span>
      </div>
      {error && (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-400/20 bg-amber-400/10 px-4 py-2 text-[11px] text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto bg-[#0f1117] p-4">
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}>
          {(people ?? []).map((p) => (
            <div key={p.skill} className="space-y-2 rounded-lg border border-white/15 bg-[#1b1d23] p-3 text-[11px]" data-testid={`person-${p.skill}`}>
              <div>
                <div className="text-sm font-medium text-white">{p.icon} {p.name}</div>
                {p.title && <div className="text-white/50">{p.title}</div>}
              </div>
              {p.role && <p className="leading-snug text-white/70">{p.role}</p>}
              {p.style && <p className="leading-snug text-white/45"><span className="text-white/35">Style: </span>{p.style}</p>}
              {p.principles.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-4 leading-snug text-white/55">
                  {p.principles.map((x) => <li key={x}>{x}</li>)}
                </ul>
              )}
              <div className="space-y-1 border-t border-white/10 pt-2">
                {p.menu.map((m) => (
                  <button
                    key={m.code}
                    disabled={!m.skill}
                    onClick={() => m.skill && onOpen(m.skill)}
                    className="flex w-full items-start gap-2 rounded px-1 py-0.5 text-left enabled:hover:bg-white/5"
                  >
                    <span className="w-9 shrink-0 font-mono text-[10px] text-white/45">{m.code}</span>
                    <span className="min-w-0 flex-1 text-white/75">{m.description}</span>
                    {m.skill && <span className="shrink-0 text-violet-300/80">→</span>}
                  </button>
                ))}
              </div>
              <div className="font-mono text-[9px] text-white/30">{p.skill}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
