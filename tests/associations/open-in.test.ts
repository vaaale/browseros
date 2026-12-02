// 086 FR-017: handing an open to an app. An app that set `opensInRunningWindow` and is
// already open gets the file or event in its most recently focused window — queued for
// it, the window brought forward — instead of a second window. Everything else
// launches, as before. Against the REAL OS store.
//
//   npm run test:unit -- tests/associations/open-in.test.ts

import { test, expect } from "@playwright/test";
import { createOSStore, type OSStoreApi } from "../../src/store/os-store";
import { _resetOpenQueueForTests, _setSchedulerForTests, setUndeliveredHandler, subscribeOpens } from "../../src/os/open-queue";
import { makeOpener, openIn } from "../../src/lib/open-client";
import { DEFAULT_SETTINGS } from "../../src/os/settings";
import type { AppManifest } from "../../src/os/types";

const base = { icon: "Puzzle", defaultWidth: 600, defaultHeight: 400 };
const EDITOR: AppManifest = { ...base, id: "editor", name: "Editor", kind: "iframe", url: "/apps/editor", opensInRunningWindow: true };
const PLAIN: AppManifest = { ...base, id: "plain", name: "Plain", kind: "iframe", url: "/apps/plain" };
const BUILTIN: AppManifest = { ...base, id: "viewer", name: "Viewer", builtin: true, opensInRunningWindow: true };

let store: OSStoreApi;
test.beforeEach(() => {
  _resetOpenQueueForTests();
  store = createOSStore({ settings: DEFAULT_SETTINGS, apps: [EDITOR, PLAIN, BUILTIN] });
});
const open = (appId: string, params: Record<string, unknown>) => openIn(store.getState(), appId, params);
const windowsOf = (appId: string) => store.getState().windows.filter((w) => w.appId === appId);

test("an app with the flag and no window open is launched, with the params", () => {
  const id = open("editor", { path: "/a.md", action: "open" });
  expect(windowsOf("editor")).toHaveLength(1);
  expect(store.getState().windows[0]).toMatchObject({ id, params: { path: "/a.md", action: "open" } });
});

test("an app with the flag and a window open gets the open in THAT window — no second window", () => {
  const first = open("editor", { path: "/a.md", action: "open" }) as string;
  const got: Record<string, unknown>[] = [];
  subscribeOpens(first, (p) => void got.push(p));
  const again = open("editor", { path: "/b.md", action: "open" });
  expect(again).toBe(first);
  expect(windowsOf("editor")).toHaveLength(1);
  expect(got).toEqual([{ path: "/b.md", action: "open" }]);
});

test("with several windows, the most recently focused one receives it, and comes forward", () => {
  const a = open("editor", { path: "/1" }) as string;
  // a second window of the same app, opened by launch (the app was not flagged then, say)
  const b = store.getState().launch("editor", { path: "/2" }) as string;
  store.getState().focus(a); // a is now the most recently focused
  const got: string[] = [];
  subscribeOpens(a, () => void got.push("a"));
  subscribeOpens(b, () => void got.push("b"));
  const target = open("editor", { path: "/3" });
  expect(target).toBe(a);
  expect(got).toEqual(["a"]);
  const z = (id: string) => store.getState().windows.find((w) => w.id === id)!.zIndex;
  expect(z(a)).toBeGreaterThan(z(b));
});

test("a minimised window is brought back", () => {
  const id = open("editor", { path: "/a.md" }) as string;
  store.getState().minimize(id);
  expect(store.getState().windows.find((w) => w.id === id)?.minimized).toBe(true);
  open("editor", { path: "/b.md" });
  expect(store.getState().windows.find((w) => w.id === id)?.minimized).toBe(false);
});

test("an app without the flag is launched as before — a second window", () => {
  open("plain", { path: "/a" });
  open("plain", { path: "/b" });
  expect(windowsOf("plain")).toHaveLength(2);
});

test("an app that is not installed is null", () => {
  expect(open("ghost", { path: "/a" })).toBeNull();
});

test("a built-in window with the flag counts as loaded: an open nobody takes is reported, not held for ever", () => {
  const reported: unknown[] = [];
  setUndeliveredHandler((id, items) => void reported.push([id, items]));
  const fired: (() => void)[] = [];
  _setSchedulerForTests((fn) => void fired.push(fn));
  const id = open("viewer", { path: "/a" }) as string;
  open("viewer", { path: "/b" });
  fired.forEach((f) => f());
  expect(reported).toEqual([[id, [{ path: "/b" }]]]);
});

test("closing a window with an open still waiting for it reports it", () => {
  const reported: unknown[] = [];
  setUndeliveredHandler((id, items) => void reported.push([id, items]));
  const id = open("editor", { path: "/a" }) as string;
  open("editor", { path: "/b" }); // queued: nobody subscribed
  store.getState().close(id);
  expect(reported).toEqual([[id, [{ path: "/b" }]]]);
});

test("makeOpener is a launch function over the store's current state", () => {
  const opener = makeOpener(() => store.getState());
  const id = opener("editor", { path: "/a" });
  expect(opener("editor", { path: "/b" })).toBe(id);
  expect(windowsOf("editor")).toHaveLength(1);
});
