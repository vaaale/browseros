// The Files app's multi-selection model (008). Pure and framework-free so the
// gestures — plain click, shift-range, ctrl/cmd toggle, select-all, marquee,
// prune — can be unit-tested without a DOM. Keyed by absolute VfsEntry.path and
// scoped to the current folder (a cwd change clears it, FR-011).
//
// The model is an anchor + a Set, per the spec's Key Entities: the anchor is the
// path a Shift-click range is measured from (a plain click re-anchors), and the
// Set is every selected item.

/** A multi-selection over the current folder. */
export interface Selection {
  /** Absolute VFS path of every selected item. */
  paths: Set<string>;
  /** The path a Shift-click range is measured from; null when none is set. */
  anchor: string | null;
}

/** An empty selection (nothing selected, no anchor). */
export function emptySelection(): Selection {
  return { paths: new Set(), anchor: null };
}

/** FR-004 / US1.3 — a plain click selects only the clicked item and re-anchors. */
export function plainClick(_prev: Selection, path: string): Selection {
  return { paths: new Set([path]), anchor: path };
}

/** FR-002 / US1.1 — Shift-click selects the contiguous run from the current
 *  anchor to the clicked item, inclusive, in list order. The anchor is left at
 *  its current value so a later Shift-click still measures from the original one
 *  (a plain click re-anchors). With no anchor, or when either endpoint is not in
 *  the list, it degrades to a single select (edge case "single-item folder"). */
export function shiftRange(prev: Selection, order: string[], clickPath: string): Selection {
  const anchor = prev.anchor ?? clickPath;
  const a = order.indexOf(anchor);
  const b = order.indexOf(clickPath);
  if (a === -1 || b === -1) return { paths: new Set([clickPath]), anchor };
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return { paths: new Set(order.slice(lo, hi + 1)), anchor };
}

/** FR-014 / US1.5 — Ctrl/Cmd+click toggles a single item in or out of the
 *  selection, leaving every other path untouched, and sets the anchor to it. */
export function toggle(prev: Selection, path: string): Selection {
  const paths = new Set(prev.paths);
  if (paths.has(path)) paths.delete(path);
  else paths.add(path);
  return { paths, anchor: path };
}

/** FR-005 / US1.4 — Ctrl/Cmd+A selects every item in the current folder. */
export function selectAll(order: string[]): Selection {
  return { paths: new Set(order), anchor: order[0] ?? null };
}

/** An axis-aligned rectangle in the same coordinate space as `rowRects`
 *  (viewport / client coordinates in the app). */
export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** FR-003 / US1.2 — select every row whose bounding box intersects the marquee
 *  rectangle on BOTH axes. Rows are width-capped and left-aligned (FR-017), so
 *  horizontal overlap is a real test, not a formality: the reserved empty band
 *  to the right of the rows is precisely where a marquee is started, and a
 *  rectangle drawn wholly inside it must select nothing even though it crosses
 *  rows vertically. `additive` (Ctrl/Cmd held) unions with the current
 *  selection; otherwise it replaces it. An empty intersection is a clean no-op
 *  (edge case "empty folder"). */
export function marqueeSelect(opts: {
  order: string[];
  rowRects: (Rect | null)[];
  rect: Rect;
  prev: Selection;
  additive: boolean;
}): Selection {
  const { order, rowRects, rect, prev, additive } = opts;
  const hits: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const r = rowRects[i];
    if (!r) continue;
    // Overlap on both axes — the rows are width-capped (FR-017), so a marquee
    // confined to the empty band beside them intersects nothing.
    const verticalOverlap = r.top < rect.bottom && r.bottom > rect.top;
    const horizontalOverlap = r.left < rect.right && r.right > rect.left;
    if (verticalOverlap && horizontalOverlap) hits.push(order[i]);
  }
  const paths = additive ? new Set<string>([...prev.paths, ...hits]) : new Set(hits);
  return { paths, anchor: hits[0] ?? prev.anchor };
}

/** After a refresh, drop any selected path that no longer exists so a stale
 *  selection never references a moved/removed item (FR-011; the receiving
 *  instance prunes after a cross-instance change). */
export function prune(prev: Selection, validPaths: Set<string>): Selection {
  const paths = new Set<string>();
  for (const p of prev.paths) if (validPaths.has(p)) paths.add(p);
  return { paths, anchor: prev.anchor && validPaths.has(prev.anchor) ? prev.anchor : null };
}

/** The absolute parent folder of a VFS path: "/a/b" -> "/a", "/a" -> "/", "/" -> "/". */
export function parentOf(p: string): string {
  if (p === "/" || p === "") return "/";
  const parts = p.split("/").filter(Boolean);
  parts.pop();
  return "/" + parts.join("/");
}

/** The basename of a VFS path ("a/b.txt" -> "b.txt"). */
export function baseName(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/** The conventional `name (n).ext` sibling that does not collide with any
 *  existing name. Client-side preview only — the server (vfs.copy/move) remains
 *  the authoritative source of the collision-safe name (ADR-2). */
export function uniqueSiblingName(name: string, existing: ReadonlySet<string> | readonly string[]): string {
  const taken = existing instanceof Set ? existing : new Set(existing);
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
    if (n > 10000) return candidate;
  }
}
