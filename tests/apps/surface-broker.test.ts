// The surface broker: what `__bos.surface.open` promises an app, and what the
// surface window may do with it (Workflows US24, FR-103/FR-104; design §34.4).
//
//   npm run test:unit -- tests/apps/surface-broker.test.ts
//
// Driven the way IframeApp and the `surface` app drive it, against the REAL OS
// store: the opener's call opens a `surface` window beside it; the surface
// app submits or its window closes; the opener's window closes and opens again.
// A surface can sit for days while the user decides, so what happens when
// either window goes away is the contract, not an edge case.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createOSStore, type OSStoreApi } from "../../src/store/os-store";
import { DEFAULT_SETTINGS } from "../../src/os/settings";
import { createSurfaceBroker, storeSurfaceDeps, type SurfaceBroker, type SurfaceDeps } from "../../src/components/apps/surface-broker";
import type { AppManifest } from "../../src/os/types";

const app = (id: string, extra: Partial<AppManifest> = {}): AppManifest => ({
  id, name: id === "workflows" ? "Workflow Manager" : id, icon: "Puzzle", defaultWidth: 600, defaultHeight: 400, ...extra,
});

const ops = (text: string) => [
  { version: "v0.9", createSurface: { surfaceId: "beats", catalogId: "basic" } },
  { version: "v0.9", updateComponents: { surfaceId: "beats", components: [{ id: "root", component: "Text", text }] } },
];

let store: OSStoreApi;
let broker: SurfaceBroker;
let deps: SurfaceDeps;
let opener: string;

test.beforeEach(() => {
  store = createOSStore({ settings: DEFAULT_SETTINGS, apps: [app("workflows"), app("surface", { hidden: true, builtin: true })] });
  opener = store.getState().launch("workflows")!;
  broker = createSurfaceBroker();
  deps = storeSurfaceDeps(store.getState);
});

const surfaceWindows = () => store.getState().windows.filter((w) => w.appId === "surface");

/** Settles `p` now, or reports it pending. */
async function state<T>(p: Promise<T>): Promise<{ resolved: T } | { rejected: Error } | "pending"> {
  const pending = Symbol();
  const r = await Promise.race([p.then((v) => ({ resolved: v }), (e: Error) => ({ rejected: e })), new Promise<typeof pending>((res) => setTimeout(() => res(pending), 10))]);
  return r === pending ? "pending" : (r as { resolved: T } | { rejected: Error });
}

test("open shows a surface window beside the opener, named for the app; submit resolves the call and closes the window", async () => {
  const call = broker.open("workflows", "Workflow Manager", { key: "beats", title: "Review the beats", operations: ops("Beat 1") }, opener, deps);
  const [win] = surfaceWindows();
  expect(win.title).toBe("Workflow Manager — Review the beats");
  const entryId = win.params!.entryId as string;
  expect(broker.get(entryId)).toMatchObject({ appId: "workflows", appName: "Workflow Manager", key: "beats", operations: ops("Beat 1"), openerPresent: true, version: 1 });
  expect(await state(call)).toBe("pending");

  broker.submit(entryId, { values: { comments: { "beat-2": "too slow" } }, context: { from: "send" } });
  expect(await state(call)).toEqual({ resolved: { values: { comments: { "beat-2": "too slow" } }, context: { from: "send" } } });
  expect(surfaceWindows()).toHaveLength(0);
  expect(broker.get(entryId)).toBeUndefined();
});

test("closing the surface window without submitting rejects the call SurfaceClosedError", async () => {
  const call = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, opener, deps);
  const [win] = surfaceWindows();
  store.getState().close(win.id);
  broker.windowClosed(win.id);
  const r = await state(call);
  expect(r).toMatchObject({ rejected: { name: "SurfaceClosedError" } });
  expect(broker.get(win.params!.entryId as string)).toBeUndefined();
});

test("opening the same key again brings the window forward, rejects the earlier call SurfaceReplacedError, and keeps the user's input when the operations are the same", async () => {
  const first = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, opener, deps);
  const [win] = surfaceWindows();
  const entryId = win.params!.entryId as string;
  const otherWindow = store.getState().launch("workflows")!; // focus moves away
  const second = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, otherWindow, deps);

  expect(await state(first)).toMatchObject({ rejected: { name: "SurfaceReplacedError" } });
  expect(surfaceWindows()).toHaveLength(1);
  expect(store.getState().focusedId).toBe(win.id);
  expect(broker.get(entryId)!.version).toBe(1);

  const third = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1, rewritten") }, otherWindow, deps);
  expect(await state(second)).toMatchObject({ rejected: { name: "SurfaceReplacedError" } });
  expect(broker.get(entryId)).toMatchObject({ version: 2, operations: ops("Beat 1, rewritten") });

  broker.submit(entryId, { values: {}, context: {} });
  expect(await state(third)).toEqual({ resolved: { values: {}, context: {} } });
});

test("keys are per app: another app's surface with the same key is its own window", () => {
  void broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("A") }, opener, deps);
  void broker.open("role-play", "Role Play", { key: "beats", operations: ops("B") }, opener, deps);
  expect(surfaceWindows()).toHaveLength(2);
});

test("when the opener's window closes, the surface stays with the user's input, refuses to submit, and the next call for the key takes it over", async () => {
  const call = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, opener, deps);
  const [win] = surfaceWindows();
  const entryId = win.params!.entryId as string;
  const seen: number[] = [];
  const off = broker.subscribe(entryId, () => seen.push(1));

  store.getState().close(opener);
  broker.windowClosed(opener);
  expect(surfaceWindows()).toHaveLength(1);
  expect(broker.get(entryId)).toMatchObject({ openerPresent: false, version: 1 });
  expect(seen.length).toBeGreaterThan(0);
  expect(() => broker.submit(entryId, { values: {}, context: {} })).toThrow(
    expect.objectContaining({ name: "SurfaceOpenerGoneError", message: "Workflow Manager was closed — open this again from Workflow Manager to send it" }),
  );
  expect(await state(call)).toBe("pending"); // nobody is listening; it is never settled into a dead frame

  const reopened = store.getState().launch("workflows")!;
  const again = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, reopened, deps);
  expect(broker.get(entryId)).toMatchObject({ openerPresent: true, version: 1 });
  broker.submit(entryId, { values: { ok: true }, context: {} });
  expect(await state(again)).toEqual({ resolved: { values: { ok: true }, context: {} } });
  off();
});

test("an invalid request is refused before any window opens", async () => {
  await expect(broker.open("workflows", "Workflow Manager", { key: "Beats", operations: ops("x") }, opener, deps)).rejects.toMatchObject({
    name: "SurfaceOpenRefusedError",
  });
  expect(surfaceWindows()).toHaveLength(0);
});

test("submitting to a surface that is not open is refused by name", () => {
  expect(() => broker.submit("workflows:nope", { values: {}, context: {} })).toThrow(
    expect.objectContaining({ name: "SurfaceOpenRefusedError", message: "surface.submit: no surface workflows:nope is open" }),
  );
});

test("a minimised surface window keeps the user's input: the draft survives until the surface changes or is settled", async () => {
  const call = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, opener, deps);
  const entryId = surfaceWindows()[0].params!.entryId as string;
  expect(broker.get(entryId)!.draft).toBeUndefined();

  // BOS unmounts a minimised window: the surface app hands its input to the broker.
  broker.keepDraft(entryId, { comments: { b2: "too slow" } });
  expect(broker.get(entryId)).toMatchObject({ draft: { comments: { b2: "too slow" } }, version: 1 });

  // Asked again for the same thing: the draft stays.
  const again = broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1") }, opener, deps);
  expect(broker.get(entryId)!.draft).toEqual({ comments: { b2: "too slow" } });
  expect(await state(call)).toMatchObject({ rejected: { name: "SurfaceReplacedError" } });

  // New operations are a new surface: the draft goes with the old one.
  void broker.open("workflows", "Workflow Manager", { key: "beats", operations: ops("Beat 1, rewritten") }, opener, deps);
  expect(broker.get(entryId)).toMatchObject({ version: 2 });
  expect(broker.get(entryId)!.draft).toBeUndefined();
  expect(await state(again)).toMatchObject({ rejected: { name: "SurfaceReplacedError" } });
});

test("keepDraft for a surface that is not open is refused by name", () => {
  expect(() => broker.keepDraft("workflows:nope", {})).toThrow(expect.objectContaining({ name: "SurfaceOpenRefusedError" }));
});
