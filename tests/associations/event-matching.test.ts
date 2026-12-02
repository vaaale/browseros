// 086, events: the same two paths as files, over event types. Which apps can handle
// an event (Open with), which one Open uses, and which apps an association may name —
// the pure functions both sides share.
//
//   npm run test:unit -- tests/associations/event-matching.test.ts

import { test, expect } from "@playwright/test";
import {
  capableEventApps,
  chooseEventOpen,
  coversEventKey,
  eventLookupKeys,
  eventPatternMatches,
  FILE_ASSOCIATION,
} from "../../src/os/associations";
import type { AppEventHandlerDeclaration, AppManifest } from "../../src/os/types";

const decl = (type: string, id = "h", displayName = "Handler"): AppEventHandlerDeclaration => ({ id, type, displayName });
const app = (id: string, eventHandlers: AppEventHandlerDeclaration[]): AppManifest => ({ id, name: id.toUpperCase(), icon: "Puzzle", defaultWidth: 1, defaultHeight: 1, eventHandlers });
const FIX = "com.bos.self-heal.fix_ready";

test("a handler's type matches an event: exactly, by namespace, or everything", () => {
  expect(eventPatternMatches(FIX, FIX)).toBe(true);
  expect(eventPatternMatches("com.bos.self-heal.*", FIX)).toBe(true);
  expect(eventPatternMatches("com.bos.*", FIX)).toBe(true);
  expect(eventPatternMatches("*", FIX)).toBe(true);
  expect(eventPatternMatches("com.bos.self-heal.fix_ready", "com.bos.self-heal.fix_readyx")).toBe(false);
  expect(eventPatternMatches("com.bos.gitops.*", FIX)).toBe(false);
  expect(eventPatternMatches("com.bos.self.*", FIX)).toBe(false); // a namespace is whole segments
});

test("Open looks an event up by its exact type, then its namespaces, most specific first", () => {
  expect(eventLookupKeys(FIX)).toEqual([FIX, "com.bos.self-heal.*", "com.bos.*", "com.*"]);
  expect(eventLookupKeys("a.b")).toEqual(["a.b", "a.*"]);
});

test("Open with: every app with a handler for the event — once each, by its first matching handler, in app order", () => {
  const apps = [
    app("studio", [decl("com.bos.self-heal.*", "sh", "Open self-heal"), decl(FIX, "fx", "Open the fix")]),
    app("chat", [decl("*", "ask", "Ask the assistant about this event")]),
    app("other", [decl("com.bos.gitops.*")]),
  ];
  const got = capableEventApps(FIX, apps);
  expect(got.map((c) => [c.appId, c.handlerId, c.label, c.via])).toEqual([
    ["studio", "sh", "Open self-heal", "com.bos.self-heal.*"],
    ["chat", "ask", "Ask the assistant about this event", "*"],
  ]);
});

test("a key may be set only to an app that has a handler covering it", () => {
  const studio = decl("com.bos.self-heal.*");
  const chat = decl("*");
  const exact = decl(FIX);
  // an exact key: the same type, a namespace containing it, or everything
  expect(coversEventKey(exact, FIX)).toBe(true);
  expect(coversEventKey(studio, FIX)).toBe(true);
  expect(coversEventKey(chat, FIX)).toBe(true);
  expect(coversEventKey(decl("com.bos.gitops.*"), FIX)).toBe(false);
  // a namespace key: the same namespace, a wider one, everything — or a narrower handler inside it
  expect(coversEventKey(studio, "com.bos.self-heal.*")).toBe(true);
  expect(coversEventKey(decl("com.bos.*"), "com.bos.self-heal.*")).toBe(true);
  expect(coversEventKey(chat, "com.bos.self-heal.*")).toBe(true);
  expect(coversEventKey(exact, "com.bos.self-heal.*")).toBe(true);
  expect(coversEventKey(decl("com.bos.gitops.x"), "com.bos.self-heal.*")).toBe(false);
});

const apps = [app("studio", [decl("com.bos.self-heal.*")]), app("chat", [decl("*")])];

test("Open: the first key with an association wins — exact type, then namespaces", () => {
  expect(chooseEventOpen(FIX, apps, { [FIX]: "chat", "com.bos.self-heal.*": "studio" }).open).toMatchObject({ kind: "app", key: FIX, app: { appId: "chat" } });
  expect(chooseEventOpen(FIX, apps, { "com.bos.self-heal.*": "studio" }).open).toMatchObject({ kind: "app", key: "com.bos.self-heal.*", app: { appId: "studio" } });
  expect(chooseEventOpen(FIX, apps, { "com.bos.*": "chat", "com.bos.self-heal.*": "studio" }).open).toMatchObject({ app: { appId: "studio" } });
});

test("an association of @file opens the event's file", () => {
  expect(chooseEventOpen("a.b.written", apps, { "a.b.written": FILE_ASSOCIATION }).open).toEqual({ kind: "file", key: "a.b.written" });
});

test("nothing configured is no app: the caller shows the Event Viewer's own detail view", () => {
  expect(chooseEventOpen(FIX, apps, {})).toEqual({ open: null, skipped: [] });
});

test("an association that cannot be honoured is skipped with its reason, and the lookup goes on", () => {
  const r = chooseEventOpen(FIX, apps, { [FIX]: "vanished", "com.bos.self-heal.*": "studio" });
  expect(r.open).toMatchObject({ app: { appId: "studio" }, key: "com.bos.self-heal.*" });
  expect(r.skipped.map((s) => [s.key, s.appId, s.why])).toEqual([[FIX, "vanished", "not-installed"]]);
  const none = chooseEventOpen("com.bos.gitops.x", apps, { "com.bos.gitops.x": "studio" });
  expect(none.open).toBeNull();
  expect(none.skipped.map((s) => s.why)).toEqual(["does-not-handle"]);
});
