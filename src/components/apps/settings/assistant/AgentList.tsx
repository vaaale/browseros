"use client";

import { Plus } from "lucide-react";
import type { AgentMeta } from "./types";
import { CHIP } from "./chip";

export interface AgentListProps {
  agents: AgentMeta[];
  /** The globally-active agent (the main chat's personality). */
  activeAgentId: string;
  /** The row currently highlighted in the master pane. */
  selectedAgentId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** "No agents yet." — not while the list could not be loaded. */
  showEmpty?: boolean;
}

/**
 * Left master pane of the Agent Settings master-detail layout. Fixed 260px
 * width, scroll-independent from the right details pane.
 */
export function AgentList({ agents, activeAgentId, selectedAgentId, onSelect, onNew, showEmpty = true }: AgentListProps) {
  return (
    <div className="flex w-[260px] shrink-0 flex-col border-r border-white/10 bg-white/[0.02]">
      <div className="shrink-0 border-b border-white/10 bg-white/5 px-3 py-2.5">
        <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-white/40">
          Agent Personalities
        </h2>
        <button
          onClick={onNew}
          className="flex w-full items-center justify-center gap-1 rounded bg-white/10 px-2.5 py-1.5 text-xs font-medium hover:bg-white/15"
        >
          <Plus size={12} className="shrink-0" />
          New Agent
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {agents.map((a) => (
          <AgentListItem
            key={a.id}
            agent={a}
            isActive={a.id === activeAgentId}
            isSelected={a.id === selectedAgentId}
            onClick={() => onSelect(a.id)}
          />
        ))}
        {agents.length === 0 && showEmpty && (
          <p className="px-2 py-3 text-xs text-white/40">No agents yet.</p>
        )}
      </div>
    </div>
  );
}

interface AgentListItemProps {
  agent: AgentMeta;
  isActive: boolean;
  isSelected: boolean;
  onClick: () => void;
}


function AgentListItem({ agent, isActive, isSelected, onClick }: AgentListItemProps) {
  // 057 FR-016a: what each agent is, at a glance.
  const itemRemoved = agent.item && !agent.item.installed;
  return (
    <button
      data-testid={`agent-row-${agent.id}`}
      onClick={onClick}
      className={`mb-1 block w-full rounded-md border px-2.5 py-2 text-left transition-colors ${
        isSelected
          ? "border-violet-500/70 bg-white/10"
          : "border-transparent hover:border-white/20 hover:bg-white/5"
      }`}
    >
      <div className="mb-0.5 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-white">
          {agent.name}
        </span>
        {isActive && <span className={`${CHIP} bg-violet-500/25 text-violet-200`}>Active</span>}
        {agent.visibility === "delegate-only" && <span className={`${CHIP} bg-white/10 text-white/50`}>Delegate-only</span>}
        {agent.item?.installed && <span className={`${CHIP} bg-sky-400/15 text-sky-200`}>{agent.item.name}</span>}
        {itemRemoved && <span className={`${CHIP} bg-amber-400/15 text-amber-200`}>Item removed</span>}
      </div>
      <p className="line-clamp-2 text-[11px] leading-snug text-white/50">
        {itemRemoved
          ? "You edited it, so it was kept when its item was uninstalled."
          : agent.description || <span className="italic text-white/30">No description</span>}
      </p>
    </button>
  );
}
