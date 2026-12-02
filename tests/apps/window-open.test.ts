// An app opens a window of ITSELF, keyed and reused, with params that arrive
// as an event (069 US1 – US3, FR-001 – FR-005, FR-007, FR-009, FR-010,
// FR-012; SC-001, SC-002, SC-004; design ADR-2, -3, -5, -6, -7; tasks T009).
//
//   npm run test:unit -- tests/apps/window-open.test.ts
//
// Before 069 an installed app could not open a window at all: the SDK's
// window namespace was `window: { setTitle }` (iframe-sdk/index.ts), and the
// gate refused `window:open` as an unknown method — `Capability "window:open"
// not granted`. Role Play's Studio could not show its picture large beside
// the chat (the user's ask, 2026-10-24).
//
// Driven the way the product drives it: a frame running the SDK the app
// receives (the real /api/iframe-sdk bundle) posts its call; the parent's
// gate (`missingCapability`) and its window broker (`handleWindowMethod`,
// what IframeApp calls) answer it against the REAL OS store; the answer goes
// back into the frame. A keyed window's frame is seeded exactly as IframeApp
// seeds it — its `window.name` (`encodeWindowName(launchOf(win))`) — and a
// reuse reaches it as the push IframeApp posts (`windowParamsMessage`). A
// "reload" is a new frame with the name the old one left: what survives a
// reload of a real frame. The real reload is e2e/069's.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createOSStore, userWindowOf, type OSStoreApi } from "../../src/store/os-store";
import { missingCapability } from "../../src/components/apps/capability-gate";
import { handleWindowMethod, WINDOW_BROKER_METHODS, windowParamsMessage } from "../../src/components/apps/window-open-broker";
import { brokerReply } from "../../src/components/apps/broker-reply";
import { decodeWindowName, encodeWindowName, launchOf, type WindowLaunch } from "../../src/os/window-open";
import { DEFAULT_SETTINGS } from "../../src/os/settings";
import type { AppCapability, AppManifest, WindowInstance } from "../../src/os/types";
import { appFrame, sdkSource, settle } from "./_sdk-frame";

type Bos = {
  window: {
    setTitle: (t: string) => Promise<unknown>;
    open: (req: Record<string, unknown>) => Promise<{ reused: boolean }>;
    readonly key: string | null;
    params: () => Record<string, unknown> | null;
    onParams: (cb: (p: Record<string, unknown>) => void) => () => void;
  };
};
type Frame = ReturnType<typeof appFrame<Bos>>;

const APP: AppManifest = { id: "rp", name: "Role Play", icon: "Drama", defaultWidth: 1000, defaultHeight: 700, kind: "iframe", url: "/apps/rp", origin: "marketplace" };
const OTHER: AppManifest = { ...APP, id: "other", name: "Other", url: "/apps/other" };

let sdk: string;
test.beforeAll(async () => {
  sdk = await sdkSource();
});

function desktop(): OSStoreApi {
  return createOSStore({ settings: DEFAULT_SETTINGS, apps: [APP, OTHER] });
}

/** The parent of a frame showing `windowId`: IframeApp's gate and window
 *  broker over the real store. Answers every window call the frame posted
 *  since the last time, in order. */
function parent(store: OSStoreApi, windowId: string, granted: AppCapability[] = []) {
  const caps = new Set<AppCapability>(granted);
  const win = () => store.getState().windows.find((w) => w.id === windowId);
  let answered = 0;
  return {
    async answer(frame: Frame) {
      while (answered < frame.posted.length) {
        const msg = frame.posted[answered++];
        if (!msg.method.startsWith("window:")) continue;
        const missing = missingCapability(msg.method, msg.params, caps);
        if (missing) {
          frame.deliver(brokerReply(msg.seq, { error: `Capability "${missing}" not granted` }));
          continue;
        }
        expect(WINDOW_BROKER_METHODS.has(msg.method)).toBe(true);
        try {
          const result = handleWindowMethod(msg.method, msg.params, {
            launchKeyed: (req) => store.getState().launchKeyed(win()!.appId, req, windowId),
            launch: () => launchOf(win()!),
          });
          frame.deliver(brokerReply(msg.seq, { result }));
        } catch (err) {
          frame.deliver(brokerReply(msg.seq, { error: err as Error }));
        }
      }
      await settle();
    },
  };
}

/** A frame showing `win`, seeded as IframeApp seeds it. */
function frameOf(win: WindowInstance, name?: string): Frame {
  const launch = launchOf(win);
  return appFrame<Bos>(sdk, { name: name ?? (launch ? encodeWindowName(launch) : "") });
}

/** The user opened the app (the Dock): its own window and its frame. */
async function openApp(store: OSStoreApi, granted: AppCapability[] = []) {
  const id = store.getState().launch(APP.id)!;
  const win = store.getState().windows.find((w) => w.id === id)!;
  const frame = frameOf(win);
  return { id, frame, parent: parent(store, id, granted) };
}

/** `bos.window.open(req)` from `frame`, answered by its parent. */
async function open(frame: Frame, p: ReturnType<typeof parent>, req: Record<string, unknown>) {
  const answer = frame.bos.window.open(req).then(
    (r) => ({ ok: r }),
    (e: Error) => ({ name: e.name, message: e.message }),
  );
  await settle();
  await p.answer(frame);
  return answer;
}

const keyed = (store: OSStoreApi) => store.getState().windows.filter((w) => w.key);

test("the gate: opening a window of itself needs no grant; naming it needs window:title (FR-001, FR-007, ADR-2)", () => {
  const none = new Set<AppCapability>();
  expect(missingCapability("window:open", { key: "viewer" }, none)).toBeNull();
  expect(missingCapability("window:state", {}, none)).toBeNull();
  expect(missingCapability("window:open", { key: "viewer", title: "Mara" }, none)).toBe("window:title");
  expect(missingCapability("window:open", { key: "viewer", title: "Mara" }, new Set<AppCapability>(["window:title"]))).toBeNull();
});

test("US1: an app with no grants opens its window 'viewer' — a second window of itself, in front, that knows its key and params", async () => {
  const store = desktop();
  const app = await openApp(store);
  expect(typeof app.frame.bos.window.open, "the SDK an app receives has window.open").toBe("function");
  // The user's window has no key (US1 AS-3), and asks the parent nothing about it.
  expect(app.frame.bos.window.key).toBeNull();
  expect(app.frame.bos.window.params()).toBeNull();
  const before = structuredClone(store.getState().windows[0]);

  expect(await open(app.frame, app.parent, { key: "viewer", params: { n: 1 } })).toEqual({ ok: { reused: false } });

  const windows = store.getState().windows;
  expect(windows).toHaveLength(2);
  const viewer = windows[1];
  expect(viewer).toMatchObject({ appId: APP.id, key: "viewer", appParams: { n: 1 }, appParamsSeq: 1, title: "Role Play", minimized: false, maximized: false });
  expect(viewer.params, "no OS launch param").toBeUndefined();
  expect(store.getState().focusedId).toBe(viewer.id);
  expect(viewer.zIndex).toBeGreaterThan(windows[0].zIndex);
  expect(windows[0], "the opener is unchanged").toEqual(before);
  expect(app.frame.posted.filter((m) => m.method === "window:state"), "an unkeyed frame asks nothing").toEqual([]);

  const inViewer = frameOf(viewer);
  expect(inViewer.bos.window.key).toBe("viewer");
  expect(inViewer.bos.window.params()).toEqual({ n: 1 });
});

test("US2: asking again reuses the window — params replaced, told as an event without a reload, restored and in front, geometry as the user left it", async () => {
  const store = desktop();
  const app = await openApp(store);
  await open(app.frame, app.parent, { key: "viewer", params: { n: 1, old: true } });
  const id = keyed(store)[0].id;
  const viewerFrame = frameOf(keyed(store)[0]);
  const viewerParent = parent(store, id);
  await viewerParent.answer(viewerFrame); // its install-time catch-up
  const heard: unknown[] = [];
  viewerFrame.bos.window.onParams((p) => heard.push(p));

  // The user moved, resized, maximised, pinned and then minimised it; the opener is in front.
  const s = store.getState();
  s.move(id, 900, 100);
  s.resize(id, { width: 500, height: 400 });
  s.toggleMaximize(id);
  s.togglePin(id);
  s.minimize(id);
  s.focus(app.id);
  const shaped = structuredClone(store.getState().windows.find((w) => w.id === id)!);

  expect(await open(app.frame, app.parent, { key: "viewer", params: { n: 2 } })).toEqual({ ok: { reused: true } });

  expect(keyed(store)).toHaveLength(1);
  const viewer = keyed(store)[0];
  expect(viewer.id).toBe(id);
  expect(viewer.appParams, "replaced, never merged").toEqual({ n: 2 });
  expect(viewer.appParamsSeq).toBe(2);
  expect(viewer.minimized).toBe(false);
  expect(store.getState().focusedId).toBe(id);
  for (const k of ["x", "y", "width", "height", "maximized", "prevBounds", "alwaysOnTop", "title"] as const) expect(viewer[k], k).toEqual(shaped[k]);

  // IframeApp posts the push; the frame is told, once, and keeps it for a reload.
  viewerFrame.deliver(windowParamsMessage(launchOf(viewer)!));
  expect(heard).toEqual([{ n: 2 }]);
  expect(viewerFrame.bos.window.params()).toEqual({ n: 2 });
  expect(decodeWindowName(viewerFrame.win.name)).toEqual({ key: "viewer", seq: 2, params: { n: 2 } });
  // The same push again (a re-render) is not news.
  viewerFrame.deliver(windowParamsMessage(launchOf(viewer)!));
  expect(heard).toHaveLength(1);

  // US2 AS-3: a reload of the frame starts with the params it was given last.
  const reloaded = appFrame<Bos>(sdk, { name: String(viewerFrame.win.name) });
  expect(reloaded.bos.window.key).toBe("viewer");
  expect(reloaded.bos.window.params()).toEqual({ n: 2 });
});

test("quick succession: a frame that started on older params is brought up to date once, and a late older push is ignored", async () => {
  const store = desktop();
  const app = await openApp(store);
  await open(app.frame, app.parent, { key: "viewer", params: { n: 1 } });
  const first = keyed(store)[0];
  // The frame was made with seq 1 …
  const viewerFrame = frameOf(first);
  // … and two more requests came while it loaded; their pushes found no listener.
  await open(app.frame, app.parent, { key: "viewer", params: { n: 2 } });
  await open(app.frame, app.parent, { key: "viewer", params: { n: 3 } });
  const heard: unknown[] = [];
  viewerFrame.bos.window.onParams((p) => heard.push(p));

  expect(viewerFrame.posted.filter((m) => m.method === "window:state")).toHaveLength(1);
  await parent(store, first.id).answer(viewerFrame);
  expect(heard).toEqual([{ n: 3 }]);
  expect(viewerFrame.bos.window.params()).toEqual({ n: 3 });
  viewerFrame.deliver(windowParamsMessage({ key: "viewer", seq: 2, params: { n: 2 } }));
  expect(heard).toHaveLength(1);
  expect(viewerFrame.bos.window.params()).toEqual({ n: 3 });
  // A push for another key is not this window's.
  viewerFrame.deliver(windowParamsMessage({ key: "other", seq: 9, params: { n: 9 } }));
  expect(heard).toHaveLength(1);
});

test("FR-004: an app's params named like BOS's own launch params stay the app's", async () => {
  const store = desktop();
  const app = await openApp(store);
  const params = { path: "/Documents/x.png", action: "open", url: "https://example.test/", origin: "local", event: { id: "e1" }, handler: "h", capabilities: ["fs:write"], title: "t" };
  expect(await open(app.frame, app.parent, { key: "viewer", params })).toEqual({ ok: { reused: false } });
  const viewer = keyed(store)[0];
  expect(viewer.params).toBeUndefined();
  expect(viewer.appParams).toEqual(params);
  expect(frameOf(viewer).bos.window.params()).toEqual(params);
});

test("US3 / FR-008: a refused request rejects by name and changes nothing (SC-004)", async () => {
  const store = desktop();
  const app = await openApp(store);
  const before = structuredClone(store.getState().windows);

  // Judged in the frame first — nothing is posted …
  const fn = await open(app.frame, app.parent, { key: "viewer", params: { f: () => 1 } });
  expect(fn).toMatchObject({ name: "WindowOpenRefusedError", message: expect.stringMatching(/^window\.open: params\.f is a function — /) });
  expect(app.frame.posted.filter((m) => m.method === "window:open")).toEqual([]);

  for (const [req, message] of [
    [{ key: "viewer", appId: OTHER.id }, 'window.open: unknown option "appId" (key, params, title, size) — an app opens only windows of itself'],
    [{ key: "Viewer" }, /^window\.open: key "Viewer" is not a window key/],
    [{ params: { n: 1 } }, /^window\.open: key is required/],
    [{ key: "v", size: { width: -1, height: 2 } }, "window.open: size must be { width, height }, two positive numbers"],
  ] as const) {
    const got = await open(app.frame, app.parent, req);
    expect(got).toMatchObject({ name: "WindowOpenRefusedError" });
    expect((got as { message: string }).message).toMatch(message);
  }
  // … and judged by the parent again: a frame need not run the SDK.
  expect(() => handleWindowMethod("window:open", { key: "v", app: "other" }, { launchKeyed: () => ({ windowId: "x", reused: false }), launch: () => undefined })).toThrow(
    'window.open: unknown option "app" (key, params, title, size) — an app opens only windows of itself',
  );
  expect(store.getState().windows).toEqual(before);
});

test("FR-007: a title needs window:title — refused by the gate without it; with it the window is titled, and a reuse may retitle", async () => {
  const store = desktop();
  const bare = await openApp(store);
  expect(await open(bare.frame, bare.parent, { key: "viewer", title: "Mara Lind — reference sheet" })).toMatchObject({ message: 'Capability "window:title" not granted' });
  expect(keyed(store)).toEqual([]);

  const titled = await openApp(store, ["window:title"]);
  await open(titled.frame, titled.parent, { key: "viewer", params: { picture: "sheet" }, title: "Mara Lind — reference sheet" });
  expect(keyed(store)[0].title).toBe("Mara Lind — reference sheet");
  await open(titled.frame, titled.parent, { key: "viewer", params: { picture: "portrait" }, title: "Mara Lind — portrait" });
  expect(keyed(store)[0].title).toBe("Mara Lind — portrait");
  await open(titled.frame, titled.parent, { key: "viewer", params: { picture: "sheet" } });
  expect(keyed(store)[0].title, "no title: kept").toBe("Mara Lind — portrait");
});

test("FR-010: at most 4 keyed windows; a fifth key is refused naming them, an open key still reuses, the user's windows never count", async () => {
  const store = desktop();
  const app = await openApp(store);
  store.getState().launch(APP.id); // a second window the user opened
  for (const key of ["a", "b", "c", "d"]) expect(await open(app.frame, app.parent, { key })).toEqual({ ok: { reused: false } });
  const before = structuredClone(store.getState().windows);

  const fifth = await open(app.frame, app.parent, { key: "e" });
  expect(fifth).toEqual({ name: "WindowOpenRefusedError", message: "window.open: Role Play has 4 windows open by key, the most an app may have (a, b, c, d) — close one first" });
  expect(store.getState().windows).toEqual(before);
  expect(await open(app.frame, app.parent, { key: "c", params: { again: true } })).toEqual({ ok: { reused: true } });

  // Another app's keyed windows are its own count.
  const otherId = store.getState().launch(OTHER.id)!;
  const otherFrame = frameOf(store.getState().windows.find((w) => w.id === otherId)!);
  expect(await open(otherFrame, parent(store, otherId), { key: "e" })).toEqual({ ok: { reused: false } });
});

test("FR-011: a new window opens beside its opener at the size asked; a reused one keeps its own", async () => {
  const store = desktop();
  const app = await openApp(store);
  const s = store.getState();
  s.move(app.id, 8, 40);
  s.resize(app.id, { width: 500, height: 600 });
  await open(app.frame, app.parent, { key: "viewer", size: { width: 640, height: 470 } });
  const viewer = keyed(store)[0];
  expect(viewer).toMatchObject({ x: 8 + 500 + 12, y: 40, width: 640, height: 470 });
  await open(app.frame, app.parent, { key: "viewer", size: { width: 300, height: 300 } });
  expect(keyed(store)[0]).toMatchObject({ x: 520, width: 640, height: 470 });
});

test("FR-012 / Q-1: the keyed window outlives its opener; closed, its key opens a new one; uninstalling closes every window", async () => {
  const store = desktop();
  const app = await openApp(store);
  await open(app.frame, app.parent, { key: "viewer" });
  const viewer = keyed(store)[0];

  store.getState().close(app.id);
  expect(store.getState().windows.map((w) => w.id)).toEqual([viewer.id]);

  // The viewer may ask for its own key: it reuses itself.
  const viewerFrame = frameOf(viewer);
  const viewerParent = parent(store, viewer.id);
  expect(await open(viewerFrame, viewerParent, { key: "viewer", params: { n: 5 } })).toEqual({ ok: { reused: true } });

  store.getState().close(viewer.id);
  const again = await openApp(store);
  expect(await open(again.frame, again.parent, { key: "viewer" })).toEqual({ ok: { reused: false } });
  store.getState().unregisterApp(APP.id);
  expect(store.getState().windows).toEqual([]);
});

test("FR-009: the Dock's window of an app is one without a key; with only keyed ones open it has none (and opens the app)", async () => {
  const store = desktop();
  const app = await openApp(store);
  await open(app.frame, app.parent, { key: "viewer" });
  // The keyed window is first in the list now? Order must not matter.
  const windows = [...store.getState().windows].reverse();
  expect(userWindowOf(windows, APP.id)?.id).toBe(app.id);
  store.getState().close(app.id);
  expect(userWindowOf(store.getState().windows, APP.id)).toBeUndefined();
  // launch — what the Dock calls then — opens the app itself, beside the keyed one.
  const id = store.getState().launch(APP.id)!;
  expect(store.getState().windows.find((w) => w.id === id)?.key).toBeUndefined();
  expect(store.getState().windows).toHaveLength(2);
});

test("a damaged launch state in window.name is reported, and the parent's answer restores the window's key and params", async () => {
  const store = desktop();
  const app = await openApp(store);
  await open(app.frame, app.parent, { key: "viewer", params: { n: 1 } });
  const viewer = keyed(store)[0];
  const damaged = appFrame<Bos>(sdk, { name: "__bos_window:{oops" });
  expect(damaged.consoleErrors.map((a) => String(a[0]))).toEqual([expect.stringContaining("window.name holds a damaged launch state")]);
  const heard: unknown[] = [];
  damaged.bos.window.onParams((p) => heard.push(p));
  await parent(store, viewer.id).answer(damaged);
  expect(damaged.bos.window.key).toBe("viewer");
  expect(heard).toEqual([{ n: 1 }]);
  expect(decodeWindowName(damaged.win.name)).toEqual({ key: "viewer", seq: 1, params: { n: 1 } } satisfies WindowLaunch);
});
