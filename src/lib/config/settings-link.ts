import "server-only";
import type { SettingsLink } from "@/os/settings-link";
import { listConfigSchemas } from "./registry";
import { listAllAgents } from "@/lib/agent/subagents/store";

// THE judge of a Settings link an app asks for (068 FR-004, FR-005, ADR-9):
// one server function, so the broker validates nothing of its own and there is
// one policy. A link Settings cannot honour is refused BY NAME, before anything
// opens.
//
// The vocabulary is the registry's (open/closed): a tab is its config
// namespace, and what it can be opened at is its schema's `link` — sections,
// and the kind of item it selects. A tab that declares nothing opens, and has
// neither.

/** A Settings link that cannot be honoured — told apart by `err.name`. */
export class SettingsLinkRefusedError extends Error {
  /** 404: no such page; 400: a malformed request. */
  readonly status: 400 | 404;
  constructor(message: string, status: 400 | 404) {
    super(message);
    this.name = "SettingsLinkRefusedError";
    this.status = status;
  }
}

const OPTIONS = ["tab", "section", "item"] as const;

const refuse = (message: string, status: 400 | 404) => new SettingsLinkRefusedError(`settings.open: ${message}`, status);

/** The normalized link, or a SettingsLinkRefusedError naming why not. Agent
 *  ids are matched exactly against what Settings lists — never by name — and
 *  a refusal says that an id does not exist (C-7: agent ids are not secret),
 *  never which ones do. */
export async function checkSettingsLink(raw: unknown): Promise<SettingsLink> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw refuse("the link must be an object { tab, section?, item? }", 400);
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!(OPTIONS as readonly string[]).includes(key)) throw refuse(`unknown option ${JSON.stringify(key)} (${OPTIONS.join(", ")})`, 400);
  }
  for (const key of OPTIONS) {
    if (key === "tab" ? typeof given.tab !== "string" : given[key] !== undefined && typeof given[key] !== "string") {
      throw refuse(`${key} must be a string`, 400);
    }
  }
  const { tab, section, item } = given as { tab: string; section?: string; item?: string };

  const schemas = listConfigSchemas();
  const schema = schemas.find((s) => s.namespace === tab);
  if (!schema) throw refuse(`no Settings tab ${JSON.stringify(tab)} (tabs: ${schemas.map((s) => s.namespace).join(", ")})`, 404);
  const page = `Settings → ${schema.title}`;
  const sections = schema.link?.sections ?? [];
  if (section !== undefined) {
    if (!sections.length) throw refuse(`${page} has no sections`, 404);
    if (!sections.includes(section)) throw refuse(`${page} has no section ${JSON.stringify(section)} (sections: ${sections.join(", ")})`, 404);
  }
  if (item !== undefined && !schema.link?.item) throw refuse(`${page} has no items`, 404);
  if (section !== undefined && schema.link?.item && item === undefined) {
    throw refuse(`a section of ${page} needs ${schema.link.item === "agent" ? "an agent" : "an item"} (item)`, 400);
  }
  if (item !== undefined && schema.link?.item === "agent") {
    if (!(await listAllAgents()).some((a) => a.id === item)) throw refuse(`no agent ${JSON.stringify(item)}`, 404);
  }
  // A namespace drawn inside another tab has no page of its own (066 FR-020):
  // its link opens the tab that draws it. Judged as its own page above, so a
  // section or item it never had is still refused by name.
  if (schema.drawnIn) return { tab: schema.drawnIn };
  return { tab, ...(section !== undefined ? { section } : {}), ...(item !== undefined ? { item } : {}) };
}
