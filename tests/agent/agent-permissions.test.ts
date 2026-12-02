// The rules of an item agent's permission overlay (068 FR-001, FR-003, C-5;
// design ADR-1, ADR-6, tasks T007).
//
//   npm run test:unit -- tests/agent/agent-permissions.test.ts
//
// The overlay is a DIFF against the item's defaults, so an update of the item
// merges by itself: its new defaults arrive, its dropped ones go, and the
// user's own choices stay. A stored full list would freeze a field at the
// moment the user touched it — the item's new tools, the other half of G-8,
// would be lost again. "Yours" reads both lists literally — an empty one is
// none of it, for every field (072).

import { test, expect } from "@playwright/test";
import {
  applyOverlay,
  filterPermitted,
  listPermits,
  overlayFor,
  yours,
  type PermissionLists,
} from "../../src/lib/agent/agent-permissions";

const lists = (o: Partial<PermissionLists> = {}): PermissionLists => ({ tools: [], skills: [], mcp: [], deferredTools: [], ...o });

test("applyOverlay keeps the defaults' order, drops what the user removed, appends what they added", () => {
  const defaults = lists({ tools: ["file_read", "file_write", "web_search"] });
  const effective = applyOverlay(defaults, { tools: { add: ["mcp_tool_call"], remove: ["file_write"] } });
  expect(effective.tools).toEqual(["file_read", "web_search", "mcp_tool_call"]);
  expect(effective.mcp).toEqual([]);
  expect(applyOverlay(defaults, undefined)).toEqual(defaults);
});

test("after an update, a newly shipped default is in and a dropped one out — the user's add and remove still applied", () => {
  const overlay = { tools: { add: ["mcp_tool_call"], remove: ["file_write"] } };
  const updated = lists({ tools: ["file_read", "file_write", "image_generate"] });
  expect(applyOverlay(updated, overlay).tools).toEqual(["file_read", "image_generate", "mcp_tool_call"]);
  // An `add` the item now ships itself is harmless: once, not twice.
  expect(applyOverlay(lists({ tools: ["mcp_tool_call"] }), overlay).tools).toEqual(["mcp_tool_call"]);
});

test("overlayFor stores next∖defaults and defaults∖next, leaves the other fields as they were", () => {
  const defaults = lists({ tools: ["a", "b"], mcp: [] });
  const current = { tools: { add: ["c"], remove: [] } };
  const overlay = overlayFor(defaults, { mcp: ["srv"] }, current);
  expect(overlay).toEqual({ tools: { add: ["c"], remove: [] }, mcp: { add: ["srv"], remove: [] } });
  expect(overlayFor(defaults, { tools: ["b", "d"] }, current)).toEqual({ tools: { add: ["d"], remove: ["a"] } });
});

test("overlayFor returns {} when next equals the defaults", () => {
  const defaults = lists({ tools: ["a", "b"], mcp: [] });
  expect(overlayFor(defaults, { mcp: [] }, { mcp: { add: ["srv"], remove: [] } })).toEqual({});
  expect(overlayFor(defaults, { tools: ["b", "a"] })).toEqual({});
});

test("yours: literal for every field — a removed default and an added entry", () => {
  expect(yours("file_write", ["file_read", "file_write"], ["file_read"])).toBe("removed");
  expect(yours("web_search", ["file_read"], ["file_read", "web_search"])).toBe("allowed");
  expect(yours("file_read", ["file_read"], ["file_read", "web_search"])).toBeUndefined();
});

test("yours (072): an item that ships no skills or servers — only what the user allowed is theirs", () => {
  // Before 072 an empty skills default read as "every skill", so allowing one
  // REMOVED all the others. Now [] is none: [s1] is s1 allowed, nothing removed.
  expect(yours("s1", [], ["s1"])).toBe("allowed");
  expect(yours("s2", [], ["s1"])).toBeUndefined();
  expect(yours("srv", [], ["srv"])).toBe("allowed");
  expect(yours("other", [], ["srv"])).toBeUndefined();
});

test("yours: deferred is deferred vs not", () => {
  expect(yours("web_search", [], ["web_search"])).toBe("allowed");
  expect(yours("web_search", ["web_search"], [])).toBe("removed");
});

test("listPermits (072): a list permits what it names, by any id; absent and empty permit nothing", () => {
  expect(listPermits(["srv"], "srv", "http://x")).toBe(true);
  expect(listPermits(["http://x"], "srv", "http://x")).toBe(true);
  expect(listPermits(["srv"], "other", "http://y")).toBe(false);
  expect(listPermits([], "srv")).toBe(false);
  expect(listPermits(undefined, "srv")).toBe(false);
});

test("filterPermitted (072): the named items in catalog order; none for absent or empty", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(filterPermitted(["c", "a"], items, (i) => i.id).map((i) => i.id)).toEqual(["a", "c"]);
  expect(filterPermitted([], items, (i) => i.id)).toEqual([]);
  expect(filterPermitted(undefined, items, (i) => i.id)).toEqual([]);
});
