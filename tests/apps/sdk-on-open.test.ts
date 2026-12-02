// `__bos.onOpen(cb)` in an app's frame (086 FR-017): an app that is already open
// is handed a file or event instead of being relaunched. Driven the way the product
// drives it: the real /api/iframe-sdk bundle in a frame; the parent's side is
// `createOpenChannel` over the real queue, which is what IframeApp wires.
//
//   npm run test:unit -- tests/apps/sdk-on-open.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createOpenChannel } from "../../src/components/apps/open-broker";
import { _resetOpenQueueForTests, enqueueOpen } from "../../src/os/open-queue";
import { appFrame, sdkSource, settle } from "./_sdk-frame";

type Bos = { onOpen: (cb: (params: Record<string, unknown>) => void) => () => void };

let sdk: string;
test.beforeAll(async () => {
  sdk = await sdkSource();
});
test.beforeEach(() => _resetOpenQueueForTests());

/** A frame, and IframeApp's side of it: `open:ready` / `open:release` go to the channel; its pushes go back in. */
function frame() {
  const f = appFrame<Bos>(sdk);
  const channel = createOpenChannel("w1", (m) => f.deliver(m));
  let answered = 0;
  const parent = async () => {
    await settle();
    while (answered < f.posted.length) {
      const msg = f.posted[answered++];
      if (msg.method === "open:ready") channel.ready();
      if (msg.method === "open:release") channel.release();
      f.deliver({ __bos_response: true, seq: msg.seq, result: { ok: true } });
    }
    await settle();
  };
  return { ...f, parent };
}

test("registering says the frame is ready — once, however many callbacks", async () => {
  const f = frame();
  f.bos.onOpen(() => {});
  f.bos.onOpen(() => {});
  await f.parent();
  expect(f.posted.filter((m) => m.method === "open:ready")).toHaveLength(1);
});

test("an open that arrived before the app registered is delivered once it does, then later ones live", async () => {
  const f = frame();
  enqueueOpen("w1", { path: "/early.md", action: "open" });
  const got: Record<string, unknown>[] = [];
  f.bos.onOpen((p) => void got.push(p));
  await f.parent();
  enqueueOpen("w1", { path: "/late.md", action: "open" });
  expect(got).toEqual([
    { path: "/early.md", action: "open" },
    { path: "/late.md", action: "open" },
  ]);
});

test("an event open carries the event launch contract", async () => {
  const f = frame();
  const got: Record<string, unknown>[] = [];
  f.bos.onOpen((p) => void got.push(p));
  await f.parent();
  enqueueOpen("w1", { event: { id: "e1", type: "a.b", seq: 3 }, handler: "h" });
  expect(got).toEqual([{ event: { id: "e1", type: "a.b", seq: 3 }, handler: "h" }]);
});

test("the callback gets its own copy, and the unsubscribe stops delivery to it", async () => {
  const f = frame();
  const got: Record<string, unknown>[] = [];
  const off = f.bos.onOpen((p) => {
    p.mutated = true;
    got.push(p);
  });
  await f.parent();
  const original = { path: "/a" };
  enqueueOpen("w1", original);
  expect(original).toEqual({ path: "/a" });
  off();
  enqueueOpen("w1", { path: "/b" });
  expect(got).toHaveLength(1);
});

test("a callback that throws does not stop the others, and is reported", async () => {
  const f = frame();
  const got: unknown[] = [];
  f.bos.onOpen(() => {
    throw new Error("boom");
  });
  f.bos.onOpen((p) => void got.push(p));
  await f.parent();
  enqueueOpen("w1", { path: "/a" });
  expect(got).toHaveLength(1);
  expect(f.consoleErrors.length).toBeGreaterThan(0);
});

test("a reload of the frame releases, so opens wait for the next page", async () => {
  const f = frame();
  f.bos.onOpen(() => {});
  await f.parent();
  f.fire("pagehide");
  await f.parent();
  expect(f.posted.some((m) => m.method === "open:release")).toBe(true);
});

test("a frame that never registers never says ready", async () => {
  const f = frame();
  await f.parent();
  expect(f.posted.some((m) => m.method === "open:ready")).toBe(false);
});

test("a message that is not an open is ignored", async () => {
  const f = frame();
  const got: unknown[] = [];
  f.bos.onOpen((p) => void got.push(p));
  await f.parent();
  f.deliver({ __bos_open: true, params: "not an object" });
  f.deliver({ something: "else" });
  expect(got).toEqual([]);
});
