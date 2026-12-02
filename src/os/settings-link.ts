// A link to a page of Settings (068 FR-004, ADR-9) — what an app asks for with
// `__bos.settings.open(...)` and what Settings honours. Framework-free: the
// server judges a link, the broker carries it and the Settings components read
// it, all by this one type.

/** The sections Settings → Agents can open an agent at — its sub-tabs. */
export const AGENT_SECTIONS = ["instructions", "skills", "tools", "mcp", "methods"] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];

/** A Settings page: a tab (its config namespace), and where the tab has them,
 *  a section and an item. */
export interface SettingsLink {
  tab: string;
  section?: string;
  item?: string;
}

/** A link as Settings receives it: `seq` grows with every open, so the same
 *  link opened twice is honoured twice. */
export type SettingsLinkRequest = SettingsLink & { seq: number };

/** The link a Settings window was opened with — its params' `link`, when it is
 *  one (Settings reads nothing else of an app's request). */
export function settingsLinkOf(params: Record<string, unknown> | undefined): SettingsLinkRequest | undefined {
  const link = params?.link as Partial<SettingsLinkRequest> | undefined;
  if (!link || typeof link.tab !== "string" || typeof link.seq !== "number") return undefined;
  return {
    tab: link.tab,
    seq: link.seq,
    ...(typeof link.section === "string" ? { section: link.section } : {}),
    ...(typeof link.item === "string" ? { item: link.item } : {}),
  };
}
