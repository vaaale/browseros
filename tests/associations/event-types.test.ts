// 086: which event types BOS knows — what lets Settings → Associations list a type
// before one has ever been emitted. Whatever emits declares what it emits (`emits`:
// an app's app.json, a service's service.json, a plugin's manifest), BOS core in one
// catalogue beside the kernel; a type seen but declared by no one is listed too, as
// undeclared (emitting stays open — 037).
//
//   npm run test:unit -- tests/associations/event-types.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { CORE_EVENTS } from "../../src/lib/events/catalogue";
import { SELF_HEAL_EVENTS } from "../../src/lib/self-heal/types";
import { CONFLICT_ESCALATED_EVENT } from "../../src/lib/gitops/sessions/types";
import { mergeKnownTypes } from "../../src/lib/associations/events";
import { normalizeEventKey } from "../../src/os/associations";
import type { AppManifest } from "../../src/os/types";

test("the core catalogue names every self-heal lifecycle event and the other core events", () => {
  const types = CORE_EVENTS.map((e) => e.type);
  for (const t of Object.values(SELF_HEAL_EVENTS)) expect(types, `self-heal ${t} must be catalogued`).toContain(t);
  expect(types).toContain(CONFLICT_ESCALATED_EVENT);
  expect(types).toContain("com.bos.gsuite.email.received");
  expect(types).toEqual(expect.arrayContaining(["gitlab.issue.opened", "gitlab.mr.opened", "gitlab.issue.noted"]));
});

test("every catalogued type is a concrete event type with a name, and appears once", () => {
  for (const e of CORE_EVENTS) {
    expect(normalizeEventKey(e.type)?.kind, e.type).toBe("type");
    expect(e.displayName.trim(), e.type).not.toBe("");
  }
  expect(new Set(CORE_EVENTS.map((e) => e.type)).size).toBe(CORE_EVENTS.length);
});

const app = (id: string, over: Partial<AppManifest>): AppManifest => ({ id, name: id.toUpperCase(), icon: "Puzzle", defaultWidth: 1, defaultHeight: 1, ...over });
const base = { core: [], apps: [], services: [], plugins: [], seen: [] };

test("known types are the union of what core, apps, services and plugins declare", () => {
  const got = mergeKnownTypes({
    core: [{ type: "com.bos.core.a", displayName: "Core A" }],
    apps: [app("wf", { emits: [{ type: "com.bos.wf.report.written", displayName: "A report was written", file: "path" }] })],
    services: [{ id: "svc", name: "Svc", emits: [{ type: "com.x.svc.done", displayName: "Done" }] }],
    plugins: [{ id: "plug", name: "Plug", emits: [{ type: "com.x.plug.tick", displayName: "Tick" }] }],
    seen: [],
  });
  expect(got.map((t) => [t.type, t.declaredBy, t.undeclared])).toEqual([
    ["com.bos.core.a", "core", false],
    ["com.bos.wf.report.written", "app", false],
    ["com.x.plug.tick", "plugin", false],
    ["com.x.svc.done", "service", false],
  ]);
  expect(got.find((t) => t.type === "com.bos.wf.report.written")).toMatchObject({ displayName: "A report was written", file: "path", declaredById: "wf" });
});

test("a type seen but declared by no one is listed, marked undeclared", () => {
  const got = mergeKnownTypes({ ...base, core: [{ type: "a.b.c", displayName: "ABC" }], seen: ["a.b.c", "com.example.build.done"] });
  expect(got.map((t) => [t.type, t.undeclared])).toEqual([
    ["a.b.c", false],
    ["com.example.build.done", true],
  ]);
});

test("a concrete type an app handles but nobody declared is listed under the handler that names it", () => {
  const got = mergeKnownTypes({ ...base, apps: [app("studio", { eventHandlers: [{ id: "x", type: "com.bos.gitops.conflict.escalated", displayName: "Open conflict resolution" }, { id: "ns", type: "com.bos.self-heal.*", displayName: "Self-heal" }, { id: "all", type: "*", displayName: "Any" }] })] });
  expect(got.map((t) => [t.type, t.displayName, t.declaredBy])).toEqual([["com.bos.gitops.conflict.escalated", "Open conflict resolution", "handler"]]);
});

test("the first declaration of a type wins, but a payload `file` field from any of them is kept", () => {
  const got = mergeKnownTypes({
    ...base,
    core: [{ type: "a.b.c", displayName: "From core" }],
    apps: [app("x", { emits: [{ type: "a.b.c", displayName: "From an app", file: "path" }] })],
  });
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ displayName: "From core", declaredBy: "core", file: "path" });
});

test("types are ordered by namespace, then name", () => {
  const got = mergeKnownTypes({ ...base, core: [{ type: "b.x.z", displayName: "" + "z" }, { type: "a.x.y", displayName: "y" }, { type: "b.x.a", displayName: "a" }] });
  expect(got.map((t) => t.type)).toEqual(["a.x.y", "b.x.a", "b.x.z"]);
});
