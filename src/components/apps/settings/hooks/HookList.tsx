"use client";

import { useRef, useState } from "react";
import { GripVertical } from "lucide-react";
import type { ItemPluginLoadFailureView, PluginStatus } from "@/lib/plugins/types";
import { scopeText } from "./scope-text";

// Settings → Hooks, the left pane: the pipeline in run order (057 design §3.11
// screens 1–3). Active sets first, in the order they run — only they have a
// grip, because only they have a run position; then the inactive ones; then
// each item whose plugin failed to load, as a Failed row with nothing to toggle.

/** The key a selected load failure is known by (a plugin id never has one). */
export const failureKey = (itemId: string) => `failure:${itemId}`;

/** "<Item> · <set>" for an item's set; a built-in's own name. */
export function hookTitle(p: PluginStatus): string {
  return p.source.kind === "item" ? `${p.source.itemName} · ${p.manifest.name}` : p.manifest.name;
}

export function HookList({
  plugins,
  loadFailures,
  selectedKey,
  showEmpty,
  onSelect,
  onToggle,
  onReorder,
  conflictsFor,
}: {
  plugins: PluginStatus[];
  loadFailures: ItemPluginLoadFailureView[];
  selectedKey: string | null;
  /** Provider hooks this set shares with another ACTIVE one (060 FR-005). */
  conflictsFor?: (pluginId: string) => { hook: string }[];
  /** "No hooks installed." — not while the list could not be loaded. */
  showEmpty: boolean;
  onSelect: (key: string) => void;
  onToggle: (pluginId: string, active: boolean) => void;
  /** Move the active set `fromId` to where the active set `toId` is. */
  onReorder: (fromId: string, toId: string) => void;
}) {
  const dragging = useRef<string | null>(null);

  return (
    <div className="flex w-[260px] shrink-0 flex-col overflow-y-auto border-r border-white/10 bg-white/[0.02]">
      <div className="shrink-0 border-b border-white/10 bg-white/5 px-3 py-2.5">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-white/40">Hook pipeline · run order</h2>
      </div>
      <div className="p-2">
        {plugins.length === 0 && loadFailures.length === 0 && showEmpty && (
          <div className="px-2 py-6 text-center">
            <p className="text-xs text-white/40">No hooks installed.</p>
          </div>
        )}
        {plugins.map((p) => (
          <HookRow
            key={p.id}
            plugin={p}
            conflicted={(conflictsFor?.(p.id).length ?? 0) > 0}
            isSelected={selectedKey === p.id}
            onSelect={() => onSelect(p.id)}
            onToggle={() => onToggle(p.id, !p.active)}
            onDragStart={() => (dragging.current = p.id)}
            acceptsDrop={() => p.active && dragging.current !== null && dragging.current !== p.id}
            onDrop={() => {
              if (dragging.current) onReorder(dragging.current, p.id);
              dragging.current = null;
            }}
          />
        ))}
        {loadFailures.map((f) => (
          <FailedRow key={f.itemId} failure={f} isSelected={selectedKey === failureKey(f.itemId)} onSelect={() => onSelect(failureKey(f.itemId))} />
        ))}
      </div>
      <p className="mt-auto border-t border-white/10 px-3 py-2 text-[10px] leading-snug text-white/30">
        Drag to change the run order. Dragging never switches a hook on or off.
      </p>
    </div>
  );
}

function rowClass(isSelected: boolean, dragOver: boolean): string {
  return `mb-1 flex items-stretch rounded-md border transition-colors ${
    dragOver ? "border-violet-400/60 bg-violet-500/10" : isSelected ? "border-violet-500/70 bg-white/10" : "border-transparent hover:border-white/20 hover:bg-white/5"
  }`;
}

function HookRow({
  plugin,
  conflicted,
  isSelected,
  onSelect,
  onToggle,
  onDragStart,
  acceptsDrop,
  onDrop,
}: {
  plugin: PluginStatus;
  /** Another ACTIVE set provides the same thing (060 FR-005). The row shows
   *  the same red dot a past failure does: both mean "this one needs
   *  attention", and inventing a second colour for a second kind of trouble
   *  is how a list stops being scannable. */
  conflicted: boolean;
  isSelected: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onDragStart: () => void;
  acceptsDrop: () => boolean;
  onDrop: () => void;
}) {
  const [dragOver, setDragOver] = useState(false);
  const scope = scopeText(plugin);

  return (
    <div
      data-testid={`hook-${plugin.id}`}
      draggable={plugin.active}
      onDragStart={onDragStart}
      onDragOver={(e) => {
        if (!acceptsDrop()) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        onDrop();
      }}
      className={rowClass(isSelected, dragOver)}
    >
      {plugin.active ? (
        <div data-testid={`hook-grip-${plugin.id}`} className="flex cursor-grab items-center px-1.5 text-white/20 hover:text-white/40 active:cursor-grabbing">
          <GripVertical size={12} />
        </div>
      ) : (
        <div className="w-6 shrink-0" />
      )}
      <button onClick={onSelect} className="min-w-0 flex-1 py-2 pr-2 text-left">
        <div className="mb-0.5 flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-white">{hookTitle(plugin)}</span>
          {(plugin.lastError || conflicted) && (
            <span
              data-testid={`hook-error-dot-${plugin.id}`}
              title={conflicted ? "Another set provides the same thing — runs in this scope fail until one is off" : "It failed since BOS started"}
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-400"
            />
          )}
          {/* The toggle — stopPropagation so it doesn't also select the row */}
          <span
            role="button"
            data-testid={`hook-toggle-${plugin.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className={`shrink-0 cursor-pointer rounded px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide transition-colors ${
              plugin.active ? "bg-green-500/25 text-green-300 hover:bg-green-500/40" : "bg-white/10 text-white/40 hover:bg-white/20"
            }`}
          >
            {plugin.active ? "Active" : "Inactive"}
          </span>
        </div>
        <p className="line-clamp-2 text-[11px] leading-snug text-white/50">
          {plugin.manifest.description ?? <span className="italic text-white/30">No description</span>}
        </p>
        <p data-testid={`hook-scope-${plugin.id}`} className="mt-0.5 truncate text-[10px] text-white/30">
          {scope.line}
        </p>
      </button>
    </div>
  );
}

function FailedRow({ failure, isSelected, onSelect }: { failure: ItemPluginLoadFailureView; isSelected: boolean; onSelect: () => void }) {
  return (
    <div data-testid={`hook-failed-${failure.itemId}`} className={rowClass(isSelected, false)}>
      <div className="w-6 shrink-0" />
      <button onClick={onSelect} className="min-w-0 flex-1 py-2 pr-2 text-left">
        <div className="mb-0.5 flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-white">{failure.itemName}</span>
          <span className="shrink-0 rounded bg-red-500/20 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-red-300">Failed</span>
        </div>
        <p className="line-clamp-2 text-[11px] leading-snug text-white/50">Its plugin failed to load.</p>
      </button>
    </div>
  );
}
