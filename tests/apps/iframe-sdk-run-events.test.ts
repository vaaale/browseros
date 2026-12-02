// The iframe SDK reports what goes wrong instead of swallowing it (055 D-5,
// FR-008/FR-009; design §3.5).
//
//   npm run test:unit -- tests/apps/iframe-sdk-run-events.test.ts
//
// src/lib/iframe-sdk/index.ts sat in the lint BASELINE and swallowed:
//   - `onRunEvent`'s attach — `call("assistant:events-attach", …).catch(() =>
//     undefined)` — so an app whose attach failed simply never received the
//     run's events; and an attach the parent ANSWERED with an error reply
//     (`{error:"unknown run", status:404}`) resolved, so no catch ever saw it;
//   - a run-event listener that threw (`catch {}`);
//   - the localStorage write-through (`.catch(() => {})`).
//
// The SDK runs in a fake opaque-origin app frame (./_sdk-frame.ts).

import { test, expect } from "@playwright/test";
import { appFrame as frame, sdkSource, settle } from "./_sdk-frame";

type RunEvent = { seq: number; type: string; [key: string]: unknown };
type Bos = {
  assistant: { onRunEvent: (runId: string, cb: (e: RunEvent) => void) => () => void };
};

let source: string;
test.beforeAll(async () => {
  source = await sdkSource();
});

const appFrame = () => frame<Bos>(source);

test("an attach the parent rejects reaches the app as an attach_error event", async () => {
  const app = appFrame();
  const events: RunEvent[] = [];
  app.bos.assistant.onRunEvent("r1", (e) => events.push(e));
  app.reply("assistant:events-attach", { error: 'Capability "assistant" not granted' });
  await settle();
  expect(events).toEqual([expect.objectContaining({ type: "attach_error", runId: "r1", error: 'Capability "assistant" not granted' })]);
});

test("an attach ANSWERED with an error reply reaches the app as an attach_error event, with its status", async () => {
  const app = appFrame();
  const events: RunEvent[] = [];
  app.bos.assistant.onRunEvent("r1", (e) => events.push(e));
  app.reply("assistant:events-attach", { result: { error: "unknown run", status: 404 } });
  await settle();
  expect(events).toEqual([expect.objectContaining({ type: "attach_error", runId: "r1", error: "unknown run", status: 404 })]);
});

test("after a failed attach, subscribing again attaches again", async () => {
  const app = appFrame();
  app.bos.assistant.onRunEvent("r1", () => {});
  app.reply("assistant:events-attach", { error: "boom" });
  await settle();
  const before = app.posted.filter((m) => m.method === "assistant:events-attach").length;
  app.bos.assistant.onRunEvent("r1", () => {});
  expect(app.posted.filter((m) => m.method === "assistant:events-attach").length).toBe(before + 1);
});

test("a listener that throws is reported, and the other listeners still receive the event", async () => {
  const app = appFrame();
  const received: RunEvent[] = [];
  app.bos.assistant.onRunEvent("r2", () => {
    throw new Error("app handler broke");
  });
  app.bos.assistant.onRunEvent("r2", (e) => received.push(e));
  app.deliver({ __bos_event: true, runId: "r2", event: { seq: 1, type: "text_delta", delta: "hi" } });
  expect(received).toHaveLength(1);
  expect(String(app.consoleErrors.flat().find((x) => x instanceof Error))).toContain("app handler broke");
});

test("a localStorage write-through that fails is logged to the app's console with its cause", async () => {
  const app = appFrame();
  // The SDK shimmed localStorage, because the native one throws here.
  (app.win.localStorage as Storage).setItem("k", "v");
  app.reply("storage:set", { error: 'Capability "storage" not granted' });
  await settle();
  expect(JSON.stringify(app.consoleErrors.map((args) => args.map(String)))).toContain('Capability \\"storage\\" not granted');
});
