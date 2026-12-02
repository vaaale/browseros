// What an agent may reach (072), and what an item's agent may reach as the item
// ships it and as the user changed it (068 FR-001, FR-003, C-1, C-5; design
// ADR-1, ADR-6).
//
// THE RULE (072): an allow-list permits exactly the ids it names. An absent
// list and an empty one both permit nothing — for tools, deferredTools, skills,
// MCP servers and methods (073), and for BOS's own agents, items' agents and ephemeral ones
// alike. `listPermits` / `filterPermitted` are its only readers.
//
// FRAMEWORK-FREE on purpose: the agent store, the prompt composer, the MCP
// gateway and Settings → Agents' grids all read lists with these functions —
// so the server and the client cannot disagree about what a list means.
//
// The overlay is a DIFF against the item's defaults, per field: `add` = ids
// the user allowed that the defaults lack, `remove` = ids the defaults have
// that the user took away. Effective = the defaults in their order, minus
// `remove`, then `add` in order — so an update of the item merges by itself:
// a default it adds is granted (unless the user removed it), one it drops goes
// (unless the user added it), and the user's own choices stay.

export const PERMISSION_FIELDS = ["tools", "skills", "mcp", "deferredTools", "methods"] as const;
export type PermissionField = (typeof PERMISSION_FIELDS)[number];
export type PermissionLists = Record<PermissionField, string[]>;
export type PermissionOverlay = Partial<Record<PermissionField, { add: string[]; remove: string[] }>>;

/** The effective lists: the defaults with the user's overlay applied. */
export function applyOverlay(defaults: PermissionLists, overlay?: PermissionOverlay): PermissionLists {
  const out = { ...defaults };
  if (!overlay) return out;
  for (const field of PERMISSION_FIELDS) {
    const diff = overlay[field];
    if (!diff) continue;
    const kept = defaults[field].filter((id) => !diff.remove.includes(id));
    out[field] = [...kept, ...diff.add.filter((id, i) => !kept.includes(id) && diff.add.indexOf(id) === i)];
  }
  return out;
}

/** The overlay that turns `defaults` into `next` for every field `next` names;
 *  the other fields keep what `current` had. Normalized: a field back at its
 *  defaults is left out, and `{}` means "the user changed nothing".
 *
 *  Literal set algebra, whatever the field's empty reading: the grids send the
 *  effective list they mean (SkillsGrid turns "all" into an explicit list
 *  before removing one), so it composes back exactly. */
export function overlayFor(defaults: PermissionLists, next: Partial<PermissionLists>, current?: PermissionOverlay): PermissionOverlay {
  const out: PermissionOverlay = { ...(current ?? {}) };
  for (const field of PERMISSION_FIELDS) {
    const wanted = next[field];
    if (wanted === undefined) continue;
    const add = wanted.filter((id, i) => !defaults[field].includes(id) && wanted.indexOf(id) === i);
    const remove = defaults[field].filter((id) => !wanted.includes(id));
    if (add.length || remove.length) out[field] = { add, remove };
    else delete out[field];
  }
  return out;
}

/** Does `list` permit any of `ids`? Only if it names one (072): an absent or
 *  empty list permits nothing. Several ids for one thing — an MCP server's
 *  name and its endpoint — are checked together. */
export function listPermits(list: readonly string[] | undefined, ...ids: string[]): boolean {
  return !!list && ids.some((id) => list.includes(id));
}

/** The items `list` permits, in catalog order (072): none for an absent or
 *  empty list. */
export function filterPermitted<T>(list: readonly string[] | undefined, items: readonly T[], idOf: (t: T) => string): T[] {
  if (!list || list.length === 0) return [];
  const set = new Set(list);
  return items.filter((t) => set.has(idOf(t)));
}

/** What `requested` asks for that `holder` cannot give: per field, the ids
 *  `holder`'s list does not permit — read through `listPermits`, so an absent
 *  or empty list gives nothing (072). A field with nothing beyond is left out,
 *  so `{}` means "all of it is the holder's to give".
 *
 *  `tools` and `deferredTools` are one pool: a deferred tool is one the
 *  holder may call, and offering it from the start grants nothing new. This
 *  is the bound on what one agent may grant another (`agent_create`): without
 *  it, an agent makes an agent with tools it lacks and delegates to it. */
export function permitsBeyond(holder: Partial<PermissionLists>, requested: Partial<PermissionLists>): Partial<PermissionLists> {
  const callable = [...(holder.tools ?? []), ...(holder.deferredTools ?? [])];
  const out: Partial<PermissionLists> = {};
  for (const field of PERMISSION_FIELDS) {
    const own = field === "tools" || field === "deferredTools" ? callable : holder[field];
    const beyond = (requested[field] ?? []).filter((id, i, all) => !listPermits(own, id) && all.indexOf(id) === i);
    if (beyond.length) out[field] = beyond;
  }
  return out;
}

/** The user's change to one entry: "allowed", "removed", or undefined (not
 *  the user's change). Both lists are read literally (072) — an item that
 *  ships two skills and a user who unticked one: only that one is the user's. */
export function yours(entry: string, defaults: readonly string[], effective: readonly string[]): "allowed" | "removed" | undefined {
  const before = defaults.includes(entry);
  const now = effective.includes(entry);
  if (before === now) return undefined;
  return now ? "allowed" : "removed";
}
