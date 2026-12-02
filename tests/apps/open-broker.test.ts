// 086 ADR-6: the iframe side of delivery in the parent. A frame that registers
// `__bos.onOpen` says `open:ready`; from then the parent pushes it every open queued
// for its window — the backlog first, in order — as `__bos_open` messages; a reloading
// frame says `open:release` and opens queue again until the next page is ready.
// Framework-free (IframeApp wires it), so it is tested without a browser.
//
//   npm run test:unit -- tests/apps/open-broker.test.ts

import { test, expect } from "@playwright/test";
import { createOpenChannel, OPEN_BROKER_METHODS } from "../../src/components/apps/open-broker";
import { _resetOpenQueueForTests, enqueueOpen } from "../../src/os/open-queue";

test.beforeEach(() => _resetOpenQueueForTests());

const channel = () => {
  const posted: unknown[] = [];
  return { posted, ch: createOpenChannel("w1", (m) => void posted.push(m)) };
};

test("the broker's methods are open:ready and open:release", () => {
  expect([...OPEN_BROKER_METHODS].sort()).toEqual(["open:ready", "open:release"]);
});

test("ready delivers what was waiting, in order, as __bos_open messages", () => {
  const { posted, ch } = channel();
  enqueueOpen("w1", { path: "/a.md" });
  enqueueOpen("w1", { path: "/b.md" });
  ch.ready();
  expect(posted).toEqual([
    { __bos_open: true, params: { path: "/a.md" } },
    { __bos_open: true, params: { path: "/b.md" } },
  ]);
});

test("after ready, an open is pushed at once; ready twice changes nothing", () => {
  const { posted, ch } = channel();
  ch.ready();
  ch.ready();
  enqueueOpen("w1", { path: "/a.md" });
  expect(posted).toHaveLength(1);
});

test("release stops delivery — opens wait for the next page's ready", () => {
  const { posted, ch } = channel();
  ch.ready();
  ch.release();
  enqueueOpen("w1", { path: "/later" });
  expect(posted).toEqual([]);
  ch.ready();
  expect(posted).toEqual([{ __bos_open: true, params: { path: "/later" } }]);
});

test("dispose (the window closing) releases", () => {
  const { posted, ch } = channel();
  ch.ready();
  ch.dispose();
  enqueueOpen("w1", { path: "/x" });
  expect(posted).toEqual([]);
});
