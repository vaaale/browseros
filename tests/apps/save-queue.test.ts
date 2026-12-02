// An auto-saving form loses no edit made while a save is in flight (found by
// 057 T059, moving the Settings tabs onto useAutoSave).
//
//   npm run test:unit -- tests/apps/save-queue.test.ts
//
// useAutoSave queued at most one save behind the one in flight, and a newer
// patch REPLACED the queued one:
//
//   pendingRef.current = { patch };
//
// so a form that saves field by field — Settings → Agents' name then its
// description, every Context Compaction field — wrote only the last field
// changed while a save was running, and showed "Saved".

import { test, expect } from "@playwright/test";
import { createSaveQueue } from "../../src/lib/save-queue";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

test("field patches queued behind a running save are all written, in one save", async () => {
  const first = gate();
  const written: unknown[] = [];
  let calls = 0;
  const done = gate();
  const queue = createSaveQueue<Record<string, unknown>>(async (patch) => {
    written.push(patch);
    if (++calls === 1) await first.opened;
    if (calls === 2) done.open();
  }, () => {});
  queue.save({ name: "Ada" });
  queue.save({ description: "a mathematician" });
  queue.save({ tools: ["read"] });
  first.open();
  await done.opened;
  expect(written).toEqual([{ name: "Ada" }, { description: "a mathematician", tools: ["read"] }]);
});

test("a later value of the same field wins", async () => {
  const first = gate();
  const written: unknown[] = [];
  const done = gate();
  const queue = createSaveQueue<Record<string, unknown>>(async (patch) => {
    written.push(patch);
    if (written.length === 1) await first.opened;
    else done.open();
  }, () => {});
  queue.save({ level: "info" });
  queue.save({ level: "warn" });
  queue.save({ level: "error" });
  first.open();
  await done.opened;
  expect(written).toEqual([{ level: "info" }, { level: "error" }]);
});

test("a whole value (not a field patch) replaces the queued one", async () => {
  const first = gate();
  const written: unknown[] = [];
  const done = gate();
  const queue = createSaveQueue<string>(async (patch) => {
    written.push(patch);
    if (written.length === 1) await first.opened;
    else done.open();
  }, () => {});
  queue.save("draft 1");
  queue.save("draft 2");
  queue.save("draft 3");
  first.open();
  await done.opened;
  expect(written).toEqual(["draft 1", "draft 3"]);
});

test("a failed save is reported with its cause", async () => {
  const outcomes: { saving: boolean; error?: Error }[] = [];
  const reported = gate();
  const queue = createSaveQueue<string>(async () => {
    throw new Error("namespace is read-only");
  }, (o) => {
    outcomes.push(o);
    if (o.error) reported.open();
  });
  queue.save("x");
  await reported.opened;
  expect(outcomes.map((o) => [o.saving, o.error?.message])).toEqual([[true, undefined], [false, "namespace is read-only"]]);
});

// Patches that each name WHICH thing they change (Settings → Tools: one tool's
// description, one group's aliases) are kept apart by that key — merged, a
// group's waiting description would have been applied to the next group.
test("keyed patches: different things are each written, the same thing merged", async () => {
  const first = gate();
  const written: unknown[] = [];
  const done = gate();
  const queue = createSaveQueue<{ groupId: string; description?: string; aliases?: string[] }>(
    async (patch) => {
      written.push(patch);
      if (written.length === 1) await first.opened;
      if (written.length === 3) done.open();
    },
    () => {},
    { keyOf: (p) => p.groupId },
  );
  queue.save({ groupId: "files", description: "running" });
  queue.save({ groupId: "web", description: "for the web" });
  queue.save({ groupId: "git", aliases: ["vcs"] });
  queue.save({ groupId: "web", aliases: ["http"] });
  first.open();
  await done.opened;
  expect(written).toEqual([
    { groupId: "files", description: "running" },
    { groupId: "web", description: "for the web", aliases: ["http"] },
    { groupId: "git", aliases: ["vcs"] },
  ]);
});
