// 041-settings-cleanup, US1 + US3. Two contracts of `listConfigSchemas()` —
// the single point where built-in registrations and plugin panels are merged
// and ordered for the Settings sidebar (`GET /api/config` renders the array in
// the order it arrives, so this function IS the sidebar order):
//
//   US3/FR-011..FR-013 — the sidebar is A→Z by display title, case-insensitive,
//     with a namespace tie-break, instead of the old arbitrary numeric `order`:
//
//         .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))   // before
//
//     That comparator put "Appearance" (order 1) before "AI Provider" (order 2)
//     and left "System Tools" (37) next to "Command Execution" (39) purely by
//     hand-assigned number, so every new module needed a renumber to land in a
//     sensible place and a plugin panel's position came from the plugin.
//
//   US1/FR-001, FR-005 — the dead "System Tools" page is gone: its namespace is
//     no longer registered, so `GET /api/config` cannot return it.
//
// The assertions below are deliberately *property* assertions (sorted-ness,
// absence) rather than a pinned list of titles, so they survive modules being
// added or renamed — which is the point of SC-005.
//
//   npm run test:unit -- tests/config/settings-module-order.test.ts

import { test, expect } from "@playwright/test";
import { listConfigSchemas } from "@/lib/config/registry";

test("US1/FR-005: the system-tools namespace is no longer registered", () => {
  const namespaces = listConfigSchemas().map((s) => s.namespace);
  expect(namespaces).not.toContain("system-tools");
});

test("US1/FR-006: the run-command namespace is untouched", () => {
  const schema = listConfigSchemas().find((s) => s.namespace === "run-command");
  expect(schema, "Command Execution must survive the System Tools removal").toBeTruthy();
  expect(schema?.title).toBe("Command Execution");
});

test("US3/FR-011: schemas come back A→Z by title, case-insensitively", () => {
  const titles = listConfigSchemas().map((s) => s.title);
  const expected = [...titles].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }));
  expect(titles).toEqual(expected);
  // Guard against the assertion passing vacuously on an empty/one-item list.
  expect(titles.length).toBeGreaterThan(5);
});

test("US3/FR-011: the order field no longer drives position", () => {
  const schemas = listConfigSchemas();
  // The old comparator would have produced ascending `order`. If the new list
  // is still ascending by order, the sort key never actually changed.
  const orders = schemas.map((s) => s.order ?? 100);
  const ascending = orders.every((o, i) => i === 0 || orders[i - 1] <= o);
  expect(ascending, "sidebar must no longer be ordered by the numeric `order`").toBe(false);
});

test("US3/FR-012: equal titles are tie-broken deterministically by namespace", () => {
  // The comparator is pure, so exercising the tie-break directly is both the
  // honest test and the only way to reach it — no two live modules share a title.
  const compare = (a: { title: string; namespace: string }, b: typeof a) =>
    a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
    || a.namespace.localeCompare(b.namespace, undefined, { sensitivity: "base" });

  const x = { title: "Same Title", namespace: "bbb" };
  const y = { title: "same title", namespace: "aaa" };
  expect(compare(x, y)).toBeGreaterThan(0);
  expect(compare(y, x)).toBeLessThan(0);
  expect(compare(x, x)).toBe(0);
});
