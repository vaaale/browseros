// Which tools Settings → Agents offers on one agent (062 ADR-8). Framework-free.

/** The catalog's tools an agent may be granted: BOS's and services' on every
 *  agent; an item's on that item's own agents only. The run gate drops an
 *  item's tool for any other agent (ADR-7), so offering it there would be a
 *  tick that silently grants nothing. */
export function toolsForAgent<T extends { item?: string }>(catalog: readonly T[], agent: { item?: { id: string } }): T[] {
  return catalog.filter((t) => t.item === undefined || t.item === agent.item?.id);
}
