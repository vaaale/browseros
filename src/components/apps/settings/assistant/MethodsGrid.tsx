"use client";

import { YoursChip, type ItemAgentView } from "./ItemPermissions";
import type { CatalogMethod } from "./types";

export interface MethodsGridProps {
  all: CatalogMethod[];
  /** The agent's methods, read literally (072): an empty list is none. */
  allowed: string[];
  onChange: (nextAllowed: string[]) => void;
  /** An installed item's agent (068): what the user changed carries "Yours". */
  item?: ItemAgentView;
}

/**
 * Grid of method cards (073): one checkbox per installed spec method. A method
 * checked here is the agent's in every run — its entry skill and all its
 * skills — with or without a work context. A run that works in a store or
 * Project bound to a method gets that method anyway; this is for an agent that
 * uses one elsewhere (GitLab triage writing specs, say).
 */
export function MethodsGrid({ all, allowed, onChange, item }: MethodsGridProps) {
  const allowedSet = new Set(allowed);
  const toggle = (id: string) => onChange(allowedSet.has(id) ? allowed.filter((x) => x !== id) : [...allowed, id]);

  if (all.length === 0) {
    return (
      <p className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] text-white/40">
        No spec methods installed.
      </p>
    );
  }

  return (
    <>
      <p className="mb-3 text-[11px] leading-snug text-white/50">
        A method checked here is this agent&apos;s in every run: its entry skill and all of its skills. A run working in a store or
        Project bound to a method gets that method anyway.
      </p>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
        {all.map((m) => (
          <label
            key={m.id}
            data-testid={`method-card-${m.id}`}
            className="flex cursor-pointer flex-col items-start rounded-md border border-white/10 bg-white/5 p-2 transition-colors hover:border-white/20 hover:bg-white/10"
          >
            <div className="mb-1 flex w-full items-center">
              <input
                type="checkbox"
                checked={allowedSet.has(m.id)}
                onChange={() => toggle(m.id)}
                className="mr-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500"
              />
              <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white">{m.label}</span>
              <span className="shrink-0 text-[10px] text-white/35">{m.builtin ? "built-in" : m.version}</span>
              <YoursChip field="methods" entry={m.id} effective={allowed} item={item} />
            </div>
            <span className="block font-mono text-[10px] leading-snug text-white/40">{m.id}</span>
          </label>
        ))}
      </div>
    </>
  );
}
