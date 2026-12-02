"use client";

import { CHIP } from "./chip";
import { yours, type PermissionField } from "@/lib/agent/agent-permissions";

// What Settings → Agents draws about an installed item's agent (068 FR-003;
// mockup D2, D3): the "Yours" chip on an entry the user changed from the
// item's default, and the hint above a grid that says what the item ships and
// that the user's changes survive its updates. The user's own agents get
// neither (C-1).

/** What the grids know about an item's agent; undefined for any other. */
export interface ItemAgentView {
  /** The item's display name. */
  itemName: string;
  agentName: string;
  /** The lists the item ships. */
  defaults: Record<PermissionField, string[]>;
}

const TITLES: Record<"allowed" | "removed", (field: PermissionField, item: string) => string> = {
  allowed: (field, item) =>
    field === "deferredTools" ? `You deferred this. ${item}'s default: not deferred.` : `You allowed this. ${item}'s default: not allowed.`,
  removed: (field, item) =>
    field === "deferredTools" ? `You stopped deferring this. ${item}'s default: deferred.` : `You removed this. ${item}'s default: allowed.`,
};

/** The "Yours" chip for one entry, or nothing when it is not the user's change. */
export function YoursChip({ field, entry, effective, item }: { field: PermissionField; entry: string; effective: string[]; item?: ItemAgentView }) {
  if (!item) return null;
  const change = yours(entry, item.defaults[field], effective);
  if (!change) return null;
  return (
    <span data-testid={`yours-${field}-${entry}`} title={TITLES[change](field, item.itemName)} className={`${CHIP} ml-1 bg-white/10 text-white/50`}>
      Yours
    </span>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the item ships, in one sentence per field (ADR-7). An empty list is
 *  none of it, for every field (072). */
function shipsSentence(field: "mcp" | "skills" | "tools", item: ItemAgentView): string {
  const ships = `${item.itemName} ships the ${item.agentName} with`;
  const n = item.defaults[field].length;
  if (field === "mcp") return n ? `${ships} ${plural(n, "MCP server", "MCP servers")}.` : `${ships} no MCP servers, so it reaches none until you allow one.`;
  if (field === "skills") return n ? `${ships} ${plural(n, "skill", "skills")}.` : `${ships} no skills, so it has none until you allow one.`;
  return n ? `${ships} ${plural(n, "tool", "tools")}.` : `${ships} no tools.`;
}

/** The hint above a grid, for an item's agent (D3). */
export function ItemPermissionsHint({ field, item }: { field: "mcp" | "skills" | "tools"; item?: ItemAgentView }) {
  if (!item) return null;
  return (
    <p data-testid="item-permissions-hint" className="mb-3 text-[11px] leading-snug text-white/50">
      {`${shipsSentence(field, item)} What you change is marked `}
      <b className="font-semibold text-white/70">Yours</b>
      {`: it is kept apart from ${item.itemName}'s copy of this agent, so ${item.itemName}'s updates keep it. Uninstalling ${item.itemName} removes it.`}
    </p>
  );
}

/** An overlay that could not be read (ADR-3): said on every permission panel. */
export function PermissionsError({ error }: { error?: string }) {
  if (!error) return null;
  return (
    <p data-testid="agent-permissions-error" className="mb-3 rounded bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
      What you allowed this agent cannot be read, so it runs nowhere until this is fixed: {error}
    </p>
  );
}
