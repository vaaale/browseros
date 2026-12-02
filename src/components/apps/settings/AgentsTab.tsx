"use client";

import { useState } from "react";
import { AssistantTab } from "./AssistantTab";
import { DefaultAgentTab } from "./DefaultAgentTab";
import { BundledAssetConflicts } from "./BundledAssetConflicts";
import type { SettingsLinkRequest } from "@/os/settings-link";

type Tab = "agents" | "default";

// Settings → Agents shell: two top-level tabs. "Agents" hosts the master-detail
// agent list (existing AssistantTab). "Default Agent" edits the shared prompt
// (seed/default_agent/AGENT.md) that opt-in agents inherit.
export function AgentsTab({ link }: { link?: SettingsLinkRequest } = {}) {
  const [tab, setTab] = useState<Tab>("agents");
  // A link to an agent opens the Agents sub-tab (068 ADR-10), once per open.
  const [linkSeq, setLinkSeq] = useState(link?.item ? link.seq : undefined);
  if (link?.item && link.seq !== linkSeq) {
    setLinkSeq(link.seq);
    setTab("agents");
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-white/10 px-2">
        <TabButton active={tab === "agents"} onClick={() => setTab("agents")}>Agents</TabButton>
        <TabButton active={tab === "default"} onClick={() => setTab("default")}>Default Agent</TabButton>
      </div>
      {tab === "agents" ? (
        <div className="shrink-0 px-2 pt-2 empty:hidden">
          <BundledAssetConflicts kind="agent" />
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        {tab === "agents" ? <AssistantTab link={link} /> : <DefaultAgentTab />}
      </div>
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`relative px-3 py-2 text-xs font-medium transition-colors ${
        active ? "text-white" : "text-white/60 hover:text-white/90"
      }`}
    >
      {children}
      <span
        className={`absolute inset-x-2 -bottom-px h-px transition-colors ${
          active ? "bg-white" : "bg-transparent"
        }`}
      />
    </button>
  );
}