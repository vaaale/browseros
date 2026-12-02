"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AgentDetails,
  AgentList,
  NewAgentDialog,
  type AgentMeta,
  type Catalog,
} from "./assistant";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { responseError } from "@/lib/http/response-error";
import type { SettingsLinkRequest } from "@/os/settings-link";

const EMPTY_CATALOG: Catalog = { tools: [], skills: [], mcp: [], methods: [] };

/**
 * Master-detail shell for Settings → Assistant. The list on the left drives
 * selection; the right pane shows the selected agent's details (name,
 * description, system prompt, capabilities). Fetches the agent inventory —
 * and the catalog of every skill/MCP/tool the picker can offer — from
 * /api/assistant/agent, which also returns the currently-active agent id
 * (used to render the "Active" pill).
 */
export function AssistantTab({ link }: { link?: SettingsLinkRequest } = {}) {
  const [agents, setAgents] = useState<AgentMeta[]>([]);
  const [activeAgentId, setActiveAgentId] = useState<string>("");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(link?.item ?? null);
  // A link selects its agent (068 ADR-10) — over the default selection, and
  // over the user's last one, once per open.
  const [linkSeq, setLinkSeq] = useState(link?.item ? link.seq : undefined);
  if (link?.item && link.seq !== linkSeq) {
    setLinkSeq(link.seq);
    setSelectedAgentId(link.item);
  }
  const [catalog, setCatalog] = useState<Catalog>(EMPTY_CATALOG);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Every agent for what it is (057 FR-016a: `?list=all` — delegate-only and
   *  item agents included). A list that could not be loaded is shown as an
   *  error, never as "no agents": it used to be swallowed into the old state. */
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/assistant/agent?list=all");
      if (!r.ok) throw new Error(await responseError(r));
      const res = (await r.json()) as { agents?: AgentMeta[]; catalog?: Catalog };
      const list: AgentMeta[] = res.agents ?? [];
      setAgents(list);
      // The built-in default agent gets the "default" highlight (there is no
      // mutable global "active agent").
      const dflt = list.find((a) => a.id === DEFAULT_AGENT_ID)?.id ?? "";
      setActiveAgentId(dflt);
      setCatalog((res.catalog as Catalog | undefined) ?? EMPTY_CATALOG);
      // Default selection to the built-in default agent, but preserve an explicit choice.
      setSelectedAgentId((prev) => prev ?? (dflt || list[0]?.id) ?? null);
      setError(null);
    } catch (err) {
      setError(`Could not load the agents: ${(err as Error).message}`);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;

  return (
    <div className="flex h-full flex-col">
      {error && (
        <p data-testid="agents-error" className="mb-3 shrink-0 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </p>
      )}
    <div className="flex min-h-0 flex-1">
      <AgentList
        agents={agents}
        showEmpty={!error}
        activeAgentId={activeAgentId}
        selectedAgentId={selectedAgentId}
        onSelect={setSelectedAgentId}
        onNew={() => setDialogOpen(true)}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {selectedAgent ? (
          // Re-key on the agent id so switching agents resets input drafts
          // without a bespoke effect inside the details components.
          <AgentDetails
            // A link re-keys it too, so a second open of the same agent lands
            // on its section again (a pending save keeps running, save-queue).
            key={`${selectedAgent.id}:${link?.item === selectedAgent.id ? link.seq : ""}`}
            agent={selectedAgent}
            link={link?.item === selectedAgent.id ? link : undefined}
            catalog={catalog}
            onSaved={load}
            onDeleted={() => {
              // Clearing the selection lets `load` re-seed it from the active
              // (protected) agent, matching the pre-selection behavior.
              setSelectedAgentId(null);
              void load();
            }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-white/40">
            Select an agent to view its details.
          </div>
        )}
      </div>
      <NewAgentDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreated={(id) => {
          setSelectedAgentId(id);
          void load();
        }}
      />
    </div>
    </div>
  );
}
