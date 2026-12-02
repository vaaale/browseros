// Settings → Associations → Events (086, mockup screen 3): how the known event types
// are grouped by namespace, what each row's select offers, and what it says when a
// namespace's association is what a type gets — `src/components/apps/settings/
// associations/events-model.ts`, the framework-free half of the section.
//
//   npm run test:unit -- tests/components/events-section-model.test.ts

import { test, expect } from "@playwright/test";
import { groupEvents, namespaceOf } from "../../src/components/apps/settings/associations/events-model";
import type { CapableEventApp, EventsListing, EventTypeRow } from "../../src/os/associations";

const capable = (appId: string, name: string, label: string): CapableEventApp => ({ appId, name, icon: "Puzzle", handlerId: "h", label, via: "x" });
const row = (type: string, over: Partial<EventTypeRow> = {}): EventTypeRow => ({
  type,
  displayName: type,
  declaredBy: "core",
  undeclared: false,
  capable: [],
  own: null,
  inherited: null,
  ...over,
});
const listing = (types: EventTypeRow[], associations: Record<string, string> = {}): EventsListing => ({ types, associations, configError: null });
const ASK = capable("chat", "Assistant", "Ask the assistant about this event");
const STUDIO = capable("studio", "Build Studio", "Review the fix");

test("a namespace is the type minus its last segment — three segments under com.bos., two elsewhere", () => {
  expect(namespaceOf("com.bos.self-heal.fix_ready")).toBe("com.bos.self-heal");
  expect(namespaceOf("com.bos.gitops.conflict.escalated")).toBe("com.bos.gitops");
  expect(namespaceOf("gitlab.issue.opened")).toBe("gitlab.issue");
  expect(namespaceOf("com.example.build.done")).toBe("com.example.build");
  expect(namespaceOf("a.b")).toBe("a");
});

test("types are grouped under their namespace, which gets a row of its own", () => {
  const groups = groupEvents(listing([row("com.bos.self-heal.fix_ready", { displayName: "A fix is ready" }), row("com.bos.self-heal.run_stuck"), row("gitlab.issue.opened")]));
  expect(groups.map((g) => [g.namespace, g.rows.length])).toEqual([
    ["com.bos.self-heal", 2],
    ["gitlab.issue", 1],
  ]);
  expect(groups[0].header).toBe("2 types · declared by BOS");
  expect(groups[0].namespaceRow.key).toBe("com.bos.self-heal.*");
});

test("a group says who declared its types — apps, services, plugins by name — or that it was only seen", () => {
  const g = groupEvents(listing([row("com.x.wf.a", { declaredBy: "app", declaredById: "workflows" }), row("com.x.wf.b", { declaredBy: "app", declaredById: "workflows" })]));
  expect(g[0].header).toBe("2 types · declared by workflows");
  const seen = groupEvents(listing([row("com.example.build.done", { declaredBy: "seen", undeclared: true })]));
  expect(seen[0].header).toBe("1 type · seen, undeclared");
});

test("a type's select offers 'nothing set', each app that can handle it, and the file only if the event refers to one", () => {
  const g = groupEvents(listing([row("a.b.c", { capable: [STUDIO, ASK] }), row("a.b.d", { capable: [ASK], file: "path" })]));
  const [plain, withFile] = g[0].rows;
  expect(plain.options.map((o) => [o.value, o.label])).toEqual([
    ["", "Event Viewer — nothing set"],
    ["studio", "Build Studio — Review the fix"],
    ["chat", "Assistant — Ask the assistant about this event"],
  ]);
  expect(withFile.options.map((o) => o.value)).toEqual(["", "chat", "@file"]);
  expect(withFile.options.at(-1)?.label).toBe("Open the file — its own default");
});

test("a type with no association of its own shows what its namespace gives it; with its own, it says so", () => {
  const types = [
    row("com.bos.s.a", { capable: [STUDIO], inherited: { key: "com.bos.s.*", appId: "studio" } }),
    row("com.bos.s.b", { capable: [STUDIO, ASK], own: "chat", inherited: { key: "com.bos.s.*", appId: "studio" } }),
  ];
  const g = groupEvents(listing(types, { "com.bos.s.*": "studio", "com.bos.s.b": "chat" }));
  const [inherits, own] = g[0].rows;
  expect(inherits).toMatchObject({ value: "", hasOwn: false });
  expect(inherits.options[0]).toEqual({ value: "", label: "Build Studio — from com.bos.s.*" });
  expect(own).toMatchObject({ value: "chat", hasOwn: true });
});

test("the namespace row offers every app that can handle any type in it, and holds the association set for the namespace", () => {
  const g = groupEvents(listing([row("a.b.c", { capable: [STUDIO] }), row("a.b.d", { capable: [STUDIO, ASK] })], { "a.b.*": "studio" }));
  expect(g[0].namespaceRow.value).toBe("studio");
  expect(g[0].namespaceRow.options.map((o) => [o.value, o.label])).toEqual([
    ["", "Event Viewer — nothing set"],
    ["studio", "Build Studio"],
    ["chat", "Assistant"],
  ]);
});

test("an app the user chose that can no longer be chosen stays in the select, marked", () => {
  const g = groupEvents(listing([row("a.b.c", { capable: [ASK], own: "gone" })], { "a.b.c": "gone" }));
  expect(g[0].rows[0].options[1]).toEqual({ value: "gone", label: "gone (cannot handle this)", unavailable: true });
});
