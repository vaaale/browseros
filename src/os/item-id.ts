// Framework-free — no server-only, no React. Safe to import from client.

/** THE item-id rule (057 fact 14) — the one copy. An item id becomes a single
 *  path segment everywhere: `system/<id>` (the install link),
 *  `user-marketplaces/<m>/items/<id>`, `app-data/<id>`, `app-storage/<id>.json`, the
 *  `/apps/<id>/` route, a marketplace's `marketplace/<id>` clone. `path.join`
 *  collapses `..` segments rather than jailing them, so an unvalidated id is an
 *  arbitrary-file-write vector, not a cosmetic concern.
 *
 *  Letters, digits, `.`, `_`, `-`; never empty, and never STARTING with a dot —
 *  which also rules out `.` and `..`. A leading dot is refused because BOS keeps
 *  its own files in `system/` beside the item links (`.method-pack-opt-ins.json`,
 *  `.plugin-opt-ins-grandfathered`): an item with such an id would install its
 *  link over one of them. */
export function isSafeItemId(id: string): boolean {
  return /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id);
}
