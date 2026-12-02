// The per-conversation write queue is ONE queue per process, whichever module
// graph a writer was compiled into (055 D-4, design §3.4 / ADR-4).
//
//   npm run test:unit -- tests/agent/write-queue-instances.test.ts
//
// Next/Turbopack compiles instrumentation.ts and the route handlers into
// separate module graphs, each with its own copy of every module. The queue
// lived in a module-level `const chains = new Map()`, so a run started from the
// instrumentation graph (conflict-session recovery → relaunchAgent →
// startAssistantRun) queued its transcript writes on a different Map than the
// feedback PATCH in a route handler. The two never serialised, and a rating
// written between the loop's read and its save was overwritten. Two fresh
// module instances here stand in for the two graphs.

/* eslint-disable @typescript-eslint/no-require-imports */
import { test, expect } from "@playwright/test";

const MODULE = "../../src/lib/agent/write-queue";
type WriteQueue = typeof import("../../src/lib/agent/write-queue");

/** A fresh instance of the module, as a second module graph would load it. The
 *  original cache entry is restored afterwards, so no later file in this worker
 *  is bound to a stray instance. */
function freshInstance(): WriteQueue {
  const resolved = require.resolve(MODULE);
  const original = require.cache[resolved];
  delete require.cache[resolved];
  try {
    return require(MODULE) as WriteQueue;
  } finally {
    if (original) require.cache[resolved] = original;
    else delete require.cache[resolved];
  }
}

test("same-key tasks serialise across two module instances", async () => {
  const a = freshInstance();
  const b = freshInstance();
  expect(a).not.toBe(b);

  const order: string[] = [];
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));

  const first = a.enqueuePerKey("conv-1", async () => {
    order.push("a-start");
    await gate;
    order.push("a-end");
  });
  const second = b.enqueuePerKey("conv-1", async () => {
    order.push("b-start");
  });

  // Give an unserialised B every chance to run before the gate opens.
  await new Promise((resolve) => setImmediate(resolve));
  openGate();
  await Promise.all([first, second]);

  expect(order).toEqual(["a-start", "a-end", "b-start"]);
  expect(a.pendingKeyCount()).toBe(0);
  expect(b.pendingKeyCount()).toBe(0);
});
