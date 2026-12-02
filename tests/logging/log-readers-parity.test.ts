// The two log readers answer the same query the same way, over the same files.
//
//   npm run test:unit -- tests/logging/log-readers-parity.test.ts
//
// /api/logs reads through the Supervisor's store (tools/supervisor/log-store.mjs)
// when it runs — every deployment — and through src/lib/logging/local-reader.ts
// when it does not. Two implementations of one contract (LogRecord, LogQuery),
// and they had drifted: the Supervisor's dropped `conversation` on write and
// ignored the `component` and `conversation` filters, so under the Supervisor a
// viewer asking for one conversation's records got everyone's (found by
// e2e/039, triaging the suite for 058). Both also read a file they could not
// open as an empty day.
//
// Written here by the Supervisor's own store, read back by both.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { readLocalLogs } from "../../src/lib/logging/local-reader";
import type { LogQuery } from "../../src/lib/logging/models/log-models";

type Store = { _ready: Promise<void>; dir: string; write(r: object): Promise<void>; query(q: LogQuery): Promise<{ msg: string }[]> };

async function supervisorStore(root: string): Promise<Store> {
  const { LogStore } = (await import("../../tools/supervisor/log-store.mjs")) as unknown as { LogStore: new (root: string) => Store };
  const store = new LogStore(root);
  await store._ready;
  return store;
}

const QUERIES: LogQuery[] = [
  {},
  { conversation: "ALPHA" },
  { component: "agent" },
  { component: "agent", conversation: "beta" },
  { level: "warn" },
  { stream: "frontend" },
];

test("the Supervisor's store and the local reader agree on every filter", async () => {
  const { dir, cleanup } = useTestDataDir("log-readers-parity");
  try {
    const store = await supervisorStore(dir);
    await store.write({ level: "info", stream: "backend", component: "agent.loop", conversation: "c-alpha", msg: "alpha", ts: 1 });
    await store.write({ level: "warn", stream: "backend", component: "agent.loop", conversation: "c-beta", msg: "beta", ts: 2 });
    await store.write({ level: "error", stream: "frontend", component: "scheduler", msg: "unrelated", ts: 3 });
    for (const q of QUERIES) {
      const viaSupervisor = (await store.query(q)).map((r) => r.msg);
      const viaLocal = (await readLocalLogs(q)).map((r) => r.msg);
      expect(viaLocal, JSON.stringify(q)).toEqual(viaSupervisor);
    }
    expect((await readLocalLogs({ conversation: "alpha" }))[0]?.conversation).toBe("c-alpha");
  } finally {
    await cleanup();
  }
});

test("a timeline the local reader cannot read is an error, not an empty day", async () => {
  const { dir, cleanup } = useTestDataDir("log-reader-unreadable");
  try {
    const store = await supervisorStore(dir);
    await store.write({ level: "info", stream: "backend", component: "c", msg: "m", ts: Date.now() });
    const timeline = readdirSync(store.dir).find((f) => f.startsWith("timeline-"))!;
    chmodSync(join(store.dir, timeline), 0o000);
    await expect(readLocalLogs({})).rejects.toThrow(/EACCES/);
    chmodSync(join(store.dir, timeline), 0o600);
  } finally {
    await cleanup();
  }
});
