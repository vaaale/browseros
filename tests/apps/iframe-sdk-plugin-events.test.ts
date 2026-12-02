// An app hears its own plugin's events through `__bos.plugin.subscribe` — in
// order, once each, resumable from the frame's cursor, and told why when the
// subscription fails (spec 057 FR-020, AS7.2; design §3.10 "SDK").
//
//   npm run test:unit -- tests/apps/iframe-sdk-plugin-events.test.ts
//
// The parent pushes `{__bos_plugin_event, kind, seq?, event?, missed?, epoch,
// error?}`; the SDK keeps the epoch and the cursor for its frame. A failed
// subscribe reaches the callback as `kind: "error"` with the cause — the way
// 055 fixed `onRunEvent`, whose failed attach used to be silence.

import { test, expect } from "@playwright/test";
import { appFrame as frame, sdkSource, settle } from "./_sdk-frame";

type PluginEvent = { kind: string; seq?: number; event?: unknown; missed?: number | null; error?: string };
type Bos = { plugin: { subscribe: (cb: (e: PluginEvent) => void, opts?: { since?: number }) => () => void } };

let source: string;
test.beforeAll(async () => {
  source = await sdkSource();
});

const appFrame = () => frame<Bos>(source);
const push = (m: Record<string, unknown>) => ({ __bos_plugin_event: true, epoch: "E1", ...m });
const subscribes = (app: ReturnType<typeof appFrame>) => app.posted.filter((m) => m.method === "plugin:subscribe");

test("pushed events reach the callback in order, once each; gaps and resets are passed on", async () => {
  const app = appFrame();
  const got: PluginEvent[] = [];
  app.bos.plugin.subscribe((e) => got.push(e));
  expect(subscribes(app).map((m) => m.params)).toEqual([{ since: 0 }]);
  app.reply("plugin:subscribe", { result: { ok: true } });

  app.deliver(push({ kind: "gap", missed: 5 }));
  app.deliver(push({ kind: "event", seq: 6, event: { n: 6 } }));
  app.deliver(push({ kind: "event", seq: 6, event: { n: 6 } }));
  app.deliver(push({ kind: "event", seq: 7, event: { n: 7 } }));
  app.deliver(push({ kind: "reset", epoch: "E2" }));
  app.deliver(push({ kind: "event", seq: 1, event: { n: 1 }, epoch: "E2" }));

  expect(got).toEqual([
    { kind: "gap", missed: 5 },
    { kind: "event", seq: 6, event: { n: 6 } },
    { kind: "event", seq: 7, event: { n: 7 } },
    { kind: "reset" },
    { kind: "event", seq: 1, event: { n: 1 } },
  ]);
});

test("a second callback shares the one subscription", async () => {
  const app = appFrame();
  const a: PluginEvent[] = [];
  const b: PluginEvent[] = [];
  app.bos.plugin.subscribe((e) => a.push(e));
  app.bos.plugin.subscribe((e) => b.push(e));
  expect(subscribes(app)).toHaveLength(1);
  app.deliver(push({ kind: "event", seq: 1, event: {} }));
  expect([a.length, b.length]).toEqual([1, 1]);
});

test("unsubscribing the last callback tells the parent; subscribing again resumes at the frame's cursor and epoch", async () => {
  const app = appFrame();
  const off = app.bos.plugin.subscribe(() => {});
  app.deliver(push({ kind: "event", seq: 7, event: {} }));
  off();
  expect(app.posted.filter((m) => m.method === "plugin:unsubscribe")).toHaveLength(1);

  app.bos.plugin.subscribe(() => {});
  expect(subscribes(app).at(-1)?.params).toEqual({ since: 7, epoch: "E1" });
});

test("a cursor the app asks for is the one the parent is sent", async () => {
  const app = appFrame();
  app.bos.plugin.subscribe(() => {}, { since: 3 });
  expect(subscribes(app)[0].params).toEqual({ since: 3 });
});

test("a subscribe the parent rejects reaches the callback as an error, and subscribing again asks again", async () => {
  const app = appFrame();
  const got: PluginEvent[] = [];
  app.bos.plugin.subscribe((e) => got.push(e));
  app.reply("plugin:subscribe", { error: 'Capability "plugin" not granted' });
  await settle();
  expect(got).toEqual([{ kind: "error", error: 'Capability "plugin" not granted' }]);

  app.bos.plugin.subscribe(() => {});
  expect(subscribes(app)).toHaveLength(2);
});

test("a refusal the parent pushes ends the subscription with its reason", async () => {
  const app = appFrame();
  const got: PluginEvent[] = [];
  app.bos.plugin.subscribe((e) => got.push(e));
  app.deliver({ __bos_plugin_event: true, kind: "error", error: 'no plugin is loaded for item "role-play"' });
  app.deliver(push({ kind: "event", seq: 1, event: {} }));
  expect(got).toEqual([{ kind: "error", error: 'no plugin is loaded for item "role-play"' }]);

  app.bos.plugin.subscribe(() => {});
  expect(subscribes(app)).toHaveLength(2);
});

test("a frame going away unsubscribes, so the parent's tail can stop", async () => {
  const app = appFrame();
  app.bos.plugin.subscribe(() => {});
  app.fire("pagehide");
  expect(app.posted.filter((m) => m.method === "plugin:unsubscribe")).toHaveLength(1);
});
