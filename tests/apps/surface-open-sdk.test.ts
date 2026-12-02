// `__bos.surface.open` as an app calls it (Workflows US24, FR-102 – FR-104;
// design §34.4): the real SDK bundle apps receive, in an opaque-origin frame,
// answered by IframeApp's path — the gate, then the surface broker with the
// store-backed deps IframeApp gives it — and the `surface` window submitting
// or closing.
//
//   npm run test:unit -- tests/apps/surface-open-sdk.test.ts
//
// Before this the SDK had no `surface` namespace, and the gate refused
// `surface:open` as an unknown method: an app had no way to ask the user
// anything in BOS's own UI.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createOSStore, type OSStoreApi } from "../../src/store/os-store";
import { missingCapability } from "../../src/components/apps/capability-gate";
import { brokerReply } from "../../src/components/apps/broker-reply";
import { createSurfaceBroker, storeSurfaceDeps, type SurfaceBroker } from "../../src/components/apps/surface-broker";
import { DEFAULT_SETTINGS } from "../../src/os/settings";
import type { AppCapability, AppManifest } from "../../src/os/types";
import { appFrame, sdkSource, settle } from "./_sdk-frame";

type Bos = { surface: { open: (req: Record<string, unknown>) => Promise<{ values: unknown; context: Record<string, unknown> }> } };

const APP: AppManifest = { id: "wf", name: "Workflow Manager", icon: "Puzzle", defaultWidth: 1000, defaultHeight: 700, kind: "iframe", url: "/apps/wf", origin: "marketplace" };
const SURFACE: AppManifest = { id: "surface", name: "Surface", icon: "Square", defaultWidth: 760, defaultHeight: 640, builtin: true, hidden: true };
const OPS = [
  { version: "v0.9", createSurface: { surfaceId: "beats", catalogId: "https://a2ui.org/specification/v0_9/basic_catalog.json" } },
  { version: "v0.9", updateComponents: { surfaceId: "beats", components: [{ id: "root", component: "Text", text: "Beat 1" }] } },
];

let sdk: string;
test.beforeAll(async () => {
  sdk = await sdkSource();
});

let store: OSStoreApi;
let broker: SurfaceBroker;
let windowId: string;
let frame: ReturnType<typeof appFrame<Bos>>;
let answered: number;

test.beforeEach(() => {
  store = createOSStore({ settings: DEFAULT_SETTINGS, apps: [APP, SURFACE] });
  broker = createSurfaceBroker();
  windowId = store.getState().launch(APP.id)!;
  frame = appFrame<Bos>(sdk);
  answered = 0;
});

/** IframeApp's answer to every call the frame posted since the last time. */
async function answer(granted: AppCapability[] = []) {
  while (answered < frame.posted.length) {
    const msg = frame.posted[answered++];
    const missing = missingCapability(msg.method, msg.params, new Set(granted));
    if (missing) {
      frame.deliver(brokerReply(msg.seq, { error: `Capability "${missing}" not granted` }));
      continue;
    }
    if (msg.method === "surface:release") {
      broker.openerGone(windowId);
      frame.deliver(brokerReply(msg.seq, { result: { ok: true } }));
      continue;
    }
    expect(msg.method).toBe("surface:open");
    broker
      .open(APP.id, APP.name, msg.params, windowId, storeSurfaceDeps(store.getState))
      .then((result) => frame.deliver(brokerReply(msg.seq, { result })))
      .catch((err: Error) => frame.deliver(brokerReply(msg.seq, { error: err })));
  }
  await settle();
}

const outcome = (p: Promise<unknown>) => p.then((ok) => ({ ok }), (e: Error) => ({ name: e.name, message: e.message }));
const surfaceWindow = () => store.getState().windows.find((w) => w.appId === "surface");

test("an app with no grants shows a surface; the user's submit is what its call resolves with", async () => {
  expect(typeof frame.bos.surface.open, "the SDK an app receives has surface.open").toBe("function");
  const call = outcome(frame.bos.surface.open({ key: "run-1-beats", title: "Review the beats", operations: OPS }));
  await settle();
  await answer();

  const win = surfaceWindow()!;
  expect(win.title).toBe("Workflow Manager — Review the beats");
  broker.submit(win.params!.entryId as string, { values: { comments: { b2: "too slow" } }, context: {} });
  await settle();
  expect(await call).toEqual({ ok: { values: { comments: { b2: "too slow" } }, context: {} } });
  expect(surfaceWindow()).toBeUndefined();
});

test("closing the surface reaches the app as SurfaceClosedError, by name", async () => {
  const call = outcome(frame.bos.surface.open({ key: "beats", operations: OPS }));
  await settle();
  await answer();
  const win = surfaceWindow()!;
  store.getState().close(win.id);
  broker.windowClosed(win.id);
  await settle();
  expect(await call).toMatchObject({ name: "SurfaceClosedError" });
});

test("the SDK refuses an invalid request itself, by name, posting nothing", async () => {
  const call = outcome(frame.bos.surface.open({ key: "beats", operations: [] }));
  await settle();
  expect(await call).toEqual({ name: "SurfaceOpenRefusedError", message: "surface.open: operations must be a non-empty array of A2UI operations" });
  expect(frame.posted).toHaveLength(0);
});

test("a reload of the app's frame lets go of its surfaces: the surface waits for the reloaded app instead of sending into the dead page", async () => {
  void outcome(frame.bos.surface.open({ key: "beats", operations: OPS }));
  await settle();
  await answer();
  const entryId = surfaceWindow()!.params!.entryId as string;
  expect(broker.get(entryId)!.openerPresent).toBe(true);

  frame.fire("pagehide");
  await settle();
  await answer();
  expect(broker.get(entryId)!.openerPresent).toBe(false);
  expect(() => broker.submit(entryId, { values: {}, context: {} })).toThrow(expect.objectContaining({ name: "SurfaceOpenerGoneError" }));

  // The reloaded page asks again and gets the answer.
  frame = appFrame<Bos>(sdk);
  answered = 0;
  const again = outcome(frame.bos.surface.open({ key: "beats", operations: OPS }));
  await settle();
  await answer();
  broker.submit(entryId, { values: { ok: 1 }, context: {} });
  await settle();
  expect(await again).toEqual({ ok: { values: { ok: 1 }, context: {} } });
});

test("a page that never asked for a surface says nothing when it goes", async () => {
  frame.fire("pagehide");
  await settle();
  expect(frame.posted).toHaveLength(0);
});
