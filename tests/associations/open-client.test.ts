// 086: the ONE client place that turns "this app, this file / this event" into a
// window — so the Files app, the Event Viewer and (later) the assistant's tool hand
// an app the same contract.
//
//   npm run test:unit -- tests/associations/open-client.test.ts

import { test, expect } from "@playwright/test";
import { launchEventIn, launchFileIn, openFileAnswer } from "../../src/lib/open-client";
import type { CapableApp, CapableEventApp, FileAnswer } from "../../src/os/associations";

const calls: [string, Record<string, unknown> | undefined][] = [];
const launch = (appId: string, params?: Record<string, unknown>) => {
  calls.push([appId, params]);
  return `w-${calls.length}`;
};
test.beforeEach(() => {
  calls.length = 0;
});

const app = (over: Partial<CapableApp> = {}): CapableApp => ({
  appId: "viewer",
  name: "Viewer",
  icon: "Puzzle",
  label: "Viewer",
  capabilities: ["render"],
  via: "text/html",
  decl: { type: "text/html", capabilities: ["render"], paramShape: { url: "raw", title: "basename", mime: true } },
  ...over,
});

test("a file opens in a render-capable app with action open, and the params its declaration asks for", () => {
  expect(launchFileIn(launch, app(), { path: "/Docs/a.html", mime: "text/html" })).toBe("w-1");
  expect(calls[0]).toEqual(["viewer", { path: "/Docs/a.html", action: "open", url: "/api/fs/raw/Docs/a.html", title: "a.html", mime: "text/html" }]);
});

test("an edit-only app is asked to edit", () => {
  launchFileIn(launch, app({ capabilities: ["edit"], decl: { type: "text/html", capabilities: ["edit"] } }), { path: "/Docs/a.html", mime: "text/html" });
  expect(calls[0][1]).toMatchObject({ action: "edit" });
});

test("an event opens in an app by the event contract: params.event { id, type, seq } and the handler id", () => {
  const eventApp: CapableEventApp = { appId: "studio", name: "Studio", icon: "Hammer", handlerId: "sh", label: "Open it", via: "a.b.*" };
  expect(launchEventIn(launch, eventApp, { id: "e1", type: "a.b.c", sequence: 7 })).toBe("w-1");
  expect(calls[0]).toEqual(["studio", { event: { id: "e1", type: "a.b.c", seq: 7 }, handler: "sh" }]);
});

const fileAnswer = (over: Partial<FileAnswer> = {}): FileAnswer => ({ path: "/Docs/sub/a.md", mime: "text/markdown", ancestors: [], source: "name", open: null, skipped: [], capable: [], configError: null, ...over });

test("a file's Open: its default app when it has one", () => {
  const viewer = { ...app(), key: "text/*" };
  openFileAnswer(launch, fileAnswer({ open: viewer }));
  expect(calls[0][0]).toBe("viewer");
});

test("a file's Open with no default is the Files app, opened on the file — its own preview/editor", () => {
  expect(openFileAnswer(launch, fileAnswer())).toBe("w-1");
  expect(calls[0]).toEqual(["files", { path: "/Docs/sub", openFile: "/Docs/sub/a.md" }]);
});
