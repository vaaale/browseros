"use client";

import { YoursChip, type ItemAgentView } from "./ItemPermissions";
import type { CatalogMcp } from "./types";

export interface McpGridProps {
  all: CatalogMcp[];
  /** The agent's (effective) MCP-server allowlist, read literally: an empty
   *  one is no server, for BOS's agents and items' alike (072). */
  allowed: string[];
  onChange: (nextAllowed: string[]) => void;
  /** An installed item's agent (068): what the user changed carries "Yours". */
  item?: ItemAgentView;
}

/** Grid of MCP-server cards (checkbox + name + description). A card is
 *  checked exactly when the allowlist names the server (072). */
export function McpGrid({ all, allowed, onChange, item }: McpGridProps) {
  const allowedSet = new Set(allowed);
  const toggle = (name: string) => onChange(allowedSet.has(name) ? allowed.filter((x) => x !== name) : [...allowed, name]);

  if (all.length === 0) {
    return (
      <p className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] text-white/40">
        No MCP servers configured.
      </p>
    );
  }

  return (
    <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
      {all.map((server) => {
        const checked = allowedSet.has(server.name);
        return (
          <label
            key={server.name}
            className="flex cursor-pointer flex-col items-start rounded-md border border-white/10 bg-white/5 p-2 transition-colors hover:border-white/20 hover:bg-white/10"
          >
            <div className="mb-1 flex w-full items-center">
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggle(server.name)}
                className="mr-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500"
              />
              <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white">
                {server.name}
              </span>
              <YoursChip field="mcp" entry={server.name} effective={allowed} item={item} />
            </div>
            <span className="block text-[10px] leading-snug text-white/50">
              {server.description || server.endpoint || "No description available"}
            </span>
          </label>
        );
      })}
    </div>
  );
}
