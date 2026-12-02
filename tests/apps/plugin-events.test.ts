// An item's plugin emits events its own app hears — in order, resumable by
// cursor, bounded, and never silently skipped (spec 057 FR-020, SC-006, AS7.2;
// design §3.10 "the event buffer", ADR-9, §8 row 29).
//
//   npm run test:unit -- tests/apps/plugin-events.test.ts
//
// Nothing pushed a plugin's events to its app: the role-play app's Monitor is a
// live view of what its plugin does, and had no channel at all. The buffer is
// in memory, per item, sequence-numbered, at most 2,000 events or 1 MB, oldest
// dropped first — never persisted, never in BOS's event store. A subscriber
// that fell behind is told how many it missed; one whose cursor came from an
// earlier process is told so (a new epoch) instead of waiting for `seq` to
// catch up.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { GET } from "../../src/app/api/plugin-events/[itemId]/route";
import { emitItemEvent } from "../../src/lib/bos-plugins/events";
import { uninstallItem } from "../../src/system/items/uninstall";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-events");
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete (globalThis as Record<string, unknown>).__bosItemEvents;
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

type Line = { type: string; [k: string]: unknown };

/** Open the stream and read `count` lines (pings skipped), then hang up. */
async function readLines(itemId: string, query: string, count: number, headers: Record<string, string> = {}): Promise<{ status: number; lines: Line[] }> {
  const abort = new AbortController();
  const res = await GET(new NextRequest(`http://bos.test/api/plugin-events/${itemId}${query}`, { headers, signal: abort.signal }), {
    params: Promise.resolve({ itemId }),
  });
  if (res.status !== 200) return { status: res.status, lines: [] };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const lines: Line[] = [];
  let buffered = "";
  while (lines.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffered.indexOf("\n")) >= 0 && lines.length < count) {
      const line = JSON.parse(buffered.slice(0, nl)) as Line;
      buffered = buffered.slice(nl + 1);
      if (line.type !== "ping") lines.push(line);
    }
  }
  abort.abort();
  await reader.cancel();
  return { status: res.status, lines };
}

/** A user-apps item whose plugin emits `count` events when it activates. */
async function emitting(count: number, size = 0): Promise<string> {
  const id = uid("events-item");
  await installOwnItem({
    id,
    plugin: `  return { activate: async () => { for (let i = 1; i <= ${count}; i++) sdk.events.emit({ n: i, pad: "x".repeat(${size}) }); } };`,
  });
  return id;
}

test("2,005 events: the buffer keeps the newest 2,000, and a reader from 0 is told it missed 5", async () => {
  const id = await emitting(2005);

  const { lines } = await readLines(id, "?since=0", 2002);

  expect(lines[0]).toMatchObject({ type: "hello", oldest: 6, latest: 2005 });
  expect(typeof lines[0].epoch).toBe("string");
  expect(lines[1]).toEqual({ type: "gap", missed: 5 });
  const events = lines.slice(2);
  expect(events).toHaveLength(2000);
  expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 2000 }, (_, i) => i + 6));
  expect(events[0]).toEqual({ type: "event", seq: 6, event: { n: 6, pad: "" } });
});

test("a reader resuming from its cursor gets only the newer events, then the live ones", async () => {
  const id = await emitting(2005);
  const { lines: first } = await readLines(id, "?since=0", 1);
  const epoch = String(first[0].epoch);

  const abort = new AbortController();
  const res = await GET(new NextRequest(`http://bos.test/api/plugin-events/${id}?since=2003&epoch=${epoch}`, { signal: abort.signal }), {
    params: Promise.resolve({ itemId: id }),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const lineCount = () => text.split("\n").filter((l) => l && !l.includes('"ping"')).length;
  /** Read until `count` lines arrived — or the stream ended (then the assertion says what came). */
  const readUntil = async (count: number) => {
    while (lineCount() < count) {
      const { value, done } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
    }
  };
  await readUntil(3);
  emitItemEvent(id, { live: true });
  await readUntil(4);
  abort.abort();
  await reader.cancel();

  const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line).filter((l) => l.type !== "ping");
  expect(lines.map((l) => (l.type === "event" ? l.seq : l.type))).toEqual(["hello", 2004, 2005, 2006]);
  expect(lines[3]).toEqual({ type: "event", seq: 2006, event: { live: true } });
});

test("the 1 MB bound drops the oldest; one event over 1 MB is refused at emit", async () => {
  const id = await emitting(20, 100_000);
  const { lines } = await readLines(id, "?since=0", 2);
  expect(lines[1]).toMatchObject({ type: "gap" });
  expect((lines[1].missed as number) > 0).toBe(true);
  expect(() => emitItemEvent(id, { big: "x".repeat(1_000_001) })).toThrow(/1000000|1 MB|too large/);
});

test("a cursor from before a restart is told so: a new epoch, missed unknown", async () => {
  const id = await emitting(3);
  const { lines: before } = await readLines(id, "?since=0", 1);
  delete (globalThis as Record<string, unknown>).__bosItemEvents; // a restart: the ring is memory only
  emitItemEvent(id, { after: "restart" });

  const { lines } = await readLines(id, `?since=3&epoch=${String(before[0].epoch)}`, 3);

  expect(lines[0].epoch).not.toBe(before[0].epoch);
  expect(lines[1]).toEqual({ type: "gap", missed: null });
  expect(lines[2]).toEqual({ type: "event", seq: 1, event: { after: "restart" } });
});

test("the buffer is shared by every module instance, and never written to disk", async () => {
  const id = await emitting(2);
  const other = freshModule<typeof import("../../src/lib/bos-plugins/events")>(require.resolve("../../src/lib/bos-plugins/events"));
  expect(other.readItemEventsSince(id, 0).events.map((e) => e.seq)).toEqual([1, 2]);
});

test("another origin is refused; an item whose plugin is not loaded is 404; uninstall drops the buffer", async () => {
  const id = await emitting(2);
  expect((await readLines(id, "?since=0", 1, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await readLines("no-such-item", "?since=0", 1)).status).toBe(404);

  await uninstallItem(id);
  expect((await readLines(id, "?since=0", 1)).status).toBe(404);
  const other = freshModule<typeof import("../../src/lib/bos-plugins/events")>(require.resolve("../../src/lib/bos-plugins/events"));
  expect(other.readItemEventsSince(id, 0).events).toEqual([]);
});

// An open stream outlives nothing it reads from: left open across an uninstall it
// would tail a ring nobody writes to any more — a reinstall makes a new one — and
// its app would wait forever for events that go elsewhere.
test("an open stream ends when its item is uninstalled", async () => {
  const id = await emitting(1);
  const res = await GET(new NextRequest(`http://bos.test/api/plugin-events/${id}?since=0`), { params: Promise.resolve({ itemId: id }) });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.split("\n").filter(Boolean).length < 2) text += decoder.decode((await reader.read()).value, { stream: true });

  await uninstallItem(id);

  let hung: ReturnType<typeof setTimeout> | undefined;
  const end = await Promise.race([
    (async () => {
      for (;;) if ((await reader.read()).done) return "ended";
    })(),
    new Promise<string>((resolve) => (hung = setTimeout(() => resolve("still open"), 5_000))),
  ]);
  clearTimeout(hung);
  if (end !== "ended") await reader.cancel();
  expect(end).toBe("ended");
});
