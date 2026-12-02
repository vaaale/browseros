"use client";

import { Plus, X } from "lucide-react";
import type { MarketplaceEntry, Step4Values } from "./wizard-types";

interface Props {
  repos: Step4Values;
  onChange: (r: Step4Values) => void;
}

interface RepoRowProps {
  label: string;
  description: string;
  url: string;
  branch: string;
  onUrl: (v: string) => void;
  onBranch: (v: string) => void;
}

function RepoRow({ label, description, url, branch, onUrl, onBranch }: RepoRowProps) {
  const branchWarning = url && !branch;
  return (
    <div className="rounded border border-white/10 bg-black/20 p-4 space-y-2">
      <div>
        <span className="text-xs font-medium text-white/80">{label}</span>
        <span className="ml-2 text-[11px] text-white/40">{description}</span>
      </div>
      <div className="grid grid-cols-[1fr_140px] gap-2">
        <div>
          <label className="mb-0.5 block text-[10px] text-white/40">URL (optional)</label>
          <input
            value={url}
            onChange={(e) => onUrl(e.target.value)}
            placeholder="https://github.com/…"
            className="w-full rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none placeholder:text-white/20"
          />
        </div>
        <div>
          <label className="mb-0.5 block text-[10px] text-white/40">Branch</label>
          <input
            value={branch}
            onChange={(e) => onBranch(e.target.value)}
            placeholder="main"
            className={`w-full rounded border px-2 py-1.5 text-xs outline-none
              ${branchWarning ? "border-amber-500/40 bg-amber-500/5" : "border-white/10 bg-black/30"}`}
          />
        </div>
      </div>
      {branchWarning && (
        <p className="text-[10px] text-amber-400/70">Enter a branch name for this URL.</p>
      )}
    </div>
  );
}

/** One of the user's own marketplaces (071): cloned or created empty, under an
 *  id that is its folder name for good. The container is RepoRow's. */
function MarketplaceRow({ entry, onChange, onRemove }: { entry: MarketplaceEntry; onChange: (e: MarketplaceEntry) => void; onRemove: () => void }) {
  const field = "w-full rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none placeholder:text-white/20";
  const pill = (on: boolean) => `rounded px-2 py-0.5 text-[11px] ${on ? "bg-white/15 text-white" : "text-white/50 hover:bg-white/10"}`;
  return (
    <div className="rounded border border-white/10 bg-black/20 p-4 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex gap-1">
          <button onClick={() => onChange({ ...entry, mode: "clone" })} className={pill(entry.mode === "clone")}>Clone</button>
          <button onClick={() => onChange({ ...entry, mode: "create" })} className={pill(entry.mode === "create")}>Create empty</button>
        </div>
        <button onClick={onRemove} title="Remove" className="rounded p-1 text-white/40 hover:bg-white/10 hover:text-white/70">
          <X size={12} />
        </button>
      </div>
      {entry.mode === "clone" && (
        <div className="grid grid-cols-[1fr_140px] gap-2">
          <div>
            <label className="mb-0.5 block text-[10px] text-white/40">URL</label>
            <input value={entry.url} onChange={(e) => onChange({ ...entry, url: e.target.value })} placeholder="https://github.com/…" className={field} />
          </div>
          <div>
            <label className="mb-0.5 block text-[10px] text-white/40">Branch</label>
            <input value={entry.branch} onChange={(e) => onChange({ ...entry, branch: e.target.value })} placeholder="main" className={field} />
          </div>
        </div>
      )}
      <div>
        <label className="mb-0.5 block text-[10px] text-white/40">Id</label>
        <input value={entry.id} onChange={(e) => onChange({ ...entry, id: e.target.value })} placeholder="my-apps" className={field} />
      </div>
    </div>
  );
}

export function Step4GitRepos({ repos, onChange }: Props) {
  const set = <K extends "bosSource" | "bosSpecs">(key: K, field: "url" | "branch", value: string) =>
    onChange({ ...repos, [key]: { ...repos[key], [field]: value } });
  const setMarketplaces = (marketplaces: MarketplaceEntry[]) => onChange({ ...repos, marketplaces });

  return (
    <div className="space-y-4">
      <p className="text-xs text-white/50">
        Connect BOS to its upstream git repositories. All fields are optional. These can be configured later in
        Settings → Repositories.
      </p>

      <RepoRow
        label="BOS Source"
        description="The BrowserOS codebase itself"
        url={repos.bosSource.url}
        branch={repos.bosSource.branch}
        onUrl={(v) => set("bosSource", "url", v)}
        onBranch={(v) => set("bosSource", "branch", v)}
      />

      <RepoRow
        label="BOS Central Specs"
        description="System spec store (replaces local seed if a URL is given)"
        url={repos.bosSpecs.url}
        branch={repos.bosSpecs.branch}
        onUrl={(v) => set("bosSpecs", "url", v)}
        onBranch={(v) => set("bosSpecs", "branch", v)}
      />

      <div>
        <div className="mb-2">
          <span className="text-xs font-medium text-white/80">Your marketplaces</span>
          <span className="ml-2 text-[11px] text-white/40">Where your apps live. Optional — add them now or later.</span>
        </div>
        <div className="space-y-2">
          {repos.marketplaces.map((entry, i) => (
            <MarketplaceRow
              key={i}
              entry={entry}
              onChange={(next) => setMarketplaces(repos.marketplaces.map((e, j) => (j === i ? next : e)))}
              onRemove={() => setMarketplaces(repos.marketplaces.filter((_, j) => j !== i))}
            />
          ))}
          <button
            onClick={() => setMarketplaces([...repos.marketplaces, { mode: "clone", url: "", branch: "", id: "" }])}
            className="inline-flex items-center gap-1.5 rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20"
          >
            <Plus size={12} /> Add marketplace
          </button>
        </div>
      </div>
    </div>
  );
}
