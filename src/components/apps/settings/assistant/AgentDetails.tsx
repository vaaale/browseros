"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AutoSaveStatus } from "../AutoSaveStatus";
import { useAutoSave, type AutoSaveStatus as AutoSaveStatusValue } from "../hooks/useAutoSave";
import { DangerZone } from "./DangerZone";
import { DetailsHeader } from "./DetailsHeader";
import { InstructionsSection } from "./InstructionsSection";
import { McpGrid } from "./McpGrid";
import { MethodsGrid } from "./MethodsGrid";
import { SkillsGrid } from "./SkillsGrid";
import { ToolAccordions } from "./ToolAccordions";
import { toolsForAgent } from "./agent-tools";
import { PROTECTED_AGENT_ID, type AgentMeta, type CapabilitiesPatch, type Catalog } from "./types";
import { responseError } from "@/lib/http/response-error";
import { AGENT_SECTIONS, type AgentSection } from "@/os/settings-link";
import { DEEP_LINK_HIGHLIGHT } from "@/components/ui/deep-link-highlight";
import { ItemPermissionsHint, PermissionsError, type ItemAgentView } from "./ItemPermissions";

export interface AgentDetailsProps {
  agent: AgentMeta;
  /** Catalog of every skill, MCP server, and capability the picker can offer. */
  catalog: Catalog;
  /** Called after a successful meta save so the parent can refresh the list. */
  onSaved?: () => void;
  /** Called after a successful DELETE so the parent can reset selection. */
  onDeleted?: () => void;
  /** The Settings link that opened this agent (068 ADR-10): its section is the
   *  first sub-tab, tinted until the user clicks it. */
  link?: { section?: string; seq: number };
}

interface MetaPatch {
  name?: string;
  description?: string;
}

/** Its sub-tabs — the sections a Settings link can open it at (068 ADR-9). */
type Tab = AgentSection;

/**
 * Right pane of the Agents tab: per-agent editor split into five sub-tabs
 * (Instructions / Skills / Tools / MCP / Methods). Every field
 * auto-saves; a single indicator top-right shows the combined save state.
 */
export function AgentDetails({ agent, catalog, onSaved, onDeleted, link }: AgentDetailsProps) {
  const linked = AGENT_SECTIONS.find((s) => s === link?.section);
  const [tab, setTab] = useState<Tab>(linked ?? "instructions");
  // An installed item's copy: what it ships, for the grids' "Yours" and hint
  // (068 FR-003). The user's own agents get nothing new (C-1).
  const item: ItemAgentView | undefined =
    agent.item && agent.itemDefaults ? { itemName: agent.item.name, agentName: agent.name, defaults: agent.itemDefaults } : undefined;

  const notifyAgentUpdated = useCallback(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("bos:agent-updated"));
    }
  }, []);

  const patchMeta = useCallback(
    async (patch: MetaPatch) => {
      const res = await fetch(`/api/subagents/${agent.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(await responseError(res));
      notifyAgentUpdated();
      onSaved?.();
    },
    [agent.id, onSaved, notifyAgentUpdated],
  );

  const patchPrompt = useCallback(
    async (systemPrompt: string) => {
      const res = await fetch("/api/assistant/agent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: agent.id, body: systemPrompt }),
      });
      if (!res.ok) throw new Error(await responseError(res));
      notifyAgentUpdated();
      onSaved?.();
    },
    [agent.id, onSaved, notifyAgentUpdated],
  );

  const patchCapabilities = useCallback(
    async (patch: CapabilitiesPatch) => {
      const res = await fetch("/api/assistant/agent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: agent.id, ...patch }),
      });
      if (!res.ok) throw new Error(await responseError(res));
      notifyAgentUpdated();
      onSaved?.();
    },
    [agent.id, onSaved, notifyAgentUpdated],
  );

  const patchUseDefault = useCallback(
    async (value: boolean) => {
      const res = await fetch("/api/assistant/agent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: agent.id, useDefaultPrompt: value }),
      });
      if (!res.ok) throw new Error(await responseError(res));
      notifyAgentUpdated();
      onSaved?.();
    },
    [agent.id, onSaved, notifyAgentUpdated],
  );

  const metaSave = useAutoSave<MetaPatch>(patchMeta);
  const promptSave = useAutoSave<string>(patchPrompt);
  const capsSave = useAutoSave<CapabilitiesPatch>(patchCapabilities);
  const defaultToggleSave = useAutoSave<boolean>(patchUseDefault);

  const combinedStatus = mergeStatus(
    metaSave.status,
    promptSave.status,
    capsSave.status,
    defaultToggleSave.status,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-white/10 px-2">
        <TabButton active={tab === "instructions"} onClick={() => setTab("instructions")} testId="agent-tab-instructions">Instructions</TabButton>
        <TabButton active={tab === "skills"} onClick={() => setTab("skills")} testId="agent-tab-skills">Skills</TabButton>
        <TabButton active={tab === "tools"} onClick={() => setTab("tools")} testId="agent-tab-tools">Tools</TabButton>
        <TabButton active={tab === "mcp"} onClick={() => setTab("mcp")} testId="agent-tab-mcp">MCP</TabButton>
        <TabButton active={tab === "methods"} onClick={() => setTab("methods")} testId="agent-tab-methods">Methods</TabButton>
        <div className="ml-auto pr-2">
          <AutoSaveStatus status={combinedStatus} />
        </div>
      </div>
      <div data-testid="agent-tab-panel" className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === "instructions" && (
          <LinkFocus active={linked === "instructions"}>
          <div className="flex flex-col">
            <AgentProvenance agent={agent} />
            <div className="shrink-0">
              <DetailsHeader
                name={agent.name}
                description={agent.description}
                onSaveName={(value) => metaSave.save({ name: value })}
                onSaveDescription={(value) => metaSave.save({ description: value })}
              />
              <UseDefaultPromptToggle
                agentId={agent.id}
                value={agent.useDefaultPrompt}
                onChange={(next) => defaultToggleSave.save(next)}
              />
            </div>
            <InstructionsSection
              systemPrompt={agent.systemPrompt}
              onSave={(value) => promptSave.save(value)}
            />
            {agent.id !== PROTECTED_AGENT_ID && onDeleted && (
              <div className="shrink-0">
                <DangerZone agentId={agent.id} agentName={agent.name} onDeleted={onDeleted} />
              </div>
            )}
          </div>
          </LinkFocus>
        )}
        {tab === "skills" && (
          <LinkFocus active={linked === "skills"}>
            <PermissionsError error={agent.permissionsError} />
            <ItemPermissionsHint field="skills" item={item} />
            <SkillsGrid
              all={catalog.skills}
              allowed={agent.skills}
              onChange={(skills) => capsSave.save({ skills })}
              item={item}
            />
          </LinkFocus>
        )}
        {tab === "tools" && (
          <LinkFocus active={linked === "tools"}>
            <PermissionsError error={agent.permissionsError} />
            <ItemPermissionsHint field="tools" item={item} />
            <ToolAccordions
              all={toolsForAgent(catalog.tools, agent)}
              allowed={agent.tools}
              deferred={agent.deferredTools}
              onChange={(tools) => capsSave.save({ tools })}
              onChangeDeferred={(deferredTools) => capsSave.save({ deferredTools })}
              item={item}
            />
          </LinkFocus>
        )}
        {tab === "mcp" && (
          <LinkFocus active={linked === "mcp"}>
            <PermissionsError error={agent.permissionsError} />
            <ItemPermissionsHint field="mcp" item={item} />
            <McpGrid
              all={catalog.mcp}
              allowed={agent.mcp}
              onChange={(mcp) => capsSave.save({ mcp })}
              item={item}
            />
          </LinkFocus>
        )}
        {tab === "methods" && (
          <LinkFocus active={linked === "methods"}>
            <PermissionsError error={agent.permissionsError} />
            <MethodsGrid
              all={catalog.methods}
              allowed={agent.methods ?? []}
              onChange={(methods) => capsSave.save({ methods })}
              item={item}
            />
          </LinkFocus>
        )}
      </div>
    </div>
  );
}

/** The section a Settings link opened (068 ADR-10, D4): Build Studio's
 *  deep-link tint around it, scrolled to the centre once, cleared only by a
 *  click inside it. Any other section renders as it is. */
function LinkFocus({ active, children }: { active: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tinted, setTinted] = useState(active);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "center" });
  }, [active]);
  if (!active) return <>{children}</>;
  return (
    <div
      ref={ref}
      data-testid="settings-focus"
      onClick={() => setTinted(false)}
      className={tinted ? [...DEEP_LINK_HIGHLIGHT, "py-2"].join(" ") : "transition-colors duration-300"}
    >
      {children}
    </div>
  );
}

function TabButton({ active, onClick, testId, children }: { active: boolean; onClick: () => void; testId: string; children: React.ReactNode }) {
  return (
    <button
      data-testid={testId}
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

function UseDefaultPromptToggle({
  agentId,
  value,
  onChange,
}: {
  agentId: string;
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    if (!value) return;
    let alive = true;
    const timer = setTimeout(() => {
      void (async () => {
        const r = await fetch("/api/assistant/default-agent");
        if (!r.ok) throw new Error(await responseError(r));
        const d = (await r.json()) as { agent?: { systemPrompt?: string } };
        if (alive) setPreview(d.agent?.systemPrompt ?? "");
      })().catch((err: Error) => {
        // Shown in the preview's place — an empty preview read as "the
        // default prompt is empty".
        if (alive) setPreview(`Could not load the default prompt: ${err.message}`);
      });
    }, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [value, agentId]);

  return (
    <div className="mb-5">
      <label className="flex cursor-pointer items-start gap-2">
        <input
          type="checkbox"
          checked={value}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500"
        />
        <span>
          <span className="text-xs font-semibold text-white">Include default prompt</span>
          <span className="mt-0.5 block text-[11px] text-white/50">
            When on, the shared default prompt (Settings → Agents → Default Agent) is prepended to this agent&apos;s system prompt.
          </span>
        </span>
      </label>
      {value && (
        <div className="mt-2 rounded border border-white/10 bg-black/20 p-2">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-white/40">
            Default prompt (read-only)
          </div>
          <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-white/70">
            {preview ?? "Loading…"}
          </pre>
        </div>
      )}
    </div>
  );
}

const VISIBILITY_LABEL: Record<AgentMeta["visibility"], string> = {
  picker: "Picker",
  "delegate-only": "Delegate-only",
  item: "Item only",
};

/** What this agent is, where it comes from, and where it may run (057
 *  FR-016a, Q-8, Q-11; design §3.11 screen 4). */
function AgentProvenance({ agent }: { agent: AgentMeta }) {
  const banner =
    agent.item && !agent.item.installed ? (
      <div data-testid="agent-banner" className="mb-4 rounded-lg border border-amber-400/20 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
        Its item <b>{agent.item.name}</b>{" "}was uninstalled. You edited this agent, so BOS kept it. It still runs only in that item&apos;s conversations.
      </div>
    ) : agent.visibility === "item" && agent.item ? (
      <div data-testid="agent-banner" className="mb-4 rounded-lg border border-sky-400/20 bg-sky-400/10 px-3 py-2 text-xs text-sky-100">
        This agent belongs to the item <b>{agent.item.name}</b>, which uses it in its own conversations. It is not offered in the agent picker and
        cannot be delegated to. It is removed with the item unless you edit it.
      </div>
    ) : agent.packId ? (
      <div data-testid="agent-banner" className="mb-4 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/60">
        From the method pack <b>{agent.packId.split(":")[0]}</b>. Edits are saved as a customisation of {agent.packId.split(":")[0]}, which keeps
        receiving the pack&apos;s updates for everything you did not change.
      </div>
    ) : null;
  return (
    <div className="mb-5 shrink-0">
      {banner}
      <div className="grid grid-cols-[140px_1fr] items-center gap-2 text-xs">
        <span className="text-white/60">Visibility</span>
        <span data-testid="agent-visibility" className="text-white/80">
          {VISIBILITY_LABEL[agent.visibility] ?? VISIBILITY_LABEL.picker}
        </span>
        <span className="text-white/60">Tool discovery</span>
        <span data-testid="agent-discovery" className="text-white/80">
          {agent.discovery === false ? "Off — find_tools and find_agent are not offered, and the prompt does not mention them" : "On"}
        </span>
      </div>
    </div>
  );
}

function mergeStatus(...values: AutoSaveStatusValue[]): AutoSaveStatusValue {
  if (values.some((v) => v === "error")) return "error";
  if (values.some((v) => v === "saving")) return "saving";
  if (values.some((v) => v === "saved")) return "saved";
  return "idle";
}