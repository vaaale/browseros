// The scheduled Mode-1 review re-reads the same conversations forever.
//
// `idleConversationIds` returns EVERY conversation whose file mtime is older
// than the threshold, and the pass takes `ids.slice(0, maxMode1)`. Nothing
// records which conversations have already been reviewed —
// `markSelfHealConversation` is called by Mode 2 (diagnostician.ts:268) and the
// fix pipeline (intake.ts:520), never by `runMode1Review` — and a Mode-1 review
// does not touch the file it reviews (`conversationId` is only tool context in
// runSubAgent; unlike runDiagnostician, runMode1Review never calls
// saveConversationMessages). So the reviewed conversation never stops being
// idle, the list never changes, and the same first three are reviewed on every
// tick.
//
// Measured on the production box: 100 idle conversations, cap 3, a 5-minute
// interval. That is the same 3 conversations reviewed ~288×/day and the other
// 97 never — while the pass reports "97 deferred to the next pass" each time,
// a rotation the code does not implement.
//
// Two rules come out of that:
//   1. a conversation reviewed once is not reviewed again until it CHANGES, and
//   2. with everything reviewed and unchanged, the pass does nothing — it does
//      not fall back to re-reviewing the oldest.
//
//   npm run test:unit -- tests/self-heal/mode1-rotation.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import * as diag from "../../src/lib/self-heal/diagnostician";
import { useSelfHealTestRoot } from "./_test-env";
import { patchSelfHealConfig } from "../../src/lib/self-heal/config";

async function writeChats(dir: string, ids: string[], now: number): Promise<void> {
  const { mkdirSync, writeFileSync, utimesSync } = await import("fs");
  const chats = join(dir, "vfs", "Documents", "Chats");
  mkdirSync(chats, { recursive: true });
  for (const id of ids) {
    const file = join(chats, `${id}.json`);
    writeFileSync(file, JSON.stringify({ id, messages: [] }), "utf8");
    const t = (now - 10 * 60_000) / 1000; // comfortably idle
    utimesSync(file, t, t);
  }
}

test.afterEach(() => {
  diag._setDiagnosticianRunnersForTests(null);
});

test("consecutive passes review DIFFERENT conversations until all are covered", async () => {
  const root = useSelfHealTestRoot("mode1-rotation");
  try {
    const now = Date.now();
    await writeChats(root.dir, ["c-a", "c-b", "c-c", "c-d", "c-e"], now);
    await patchSelfHealConfig({ enabled: true, "diagnostician.scheduled": true });

    const reviewed: string[] = [];
    diag._setDiagnosticianRunnersForTests({
      diagnose: async () => ({ ok: true }),
      mode1: async (id: string) => {
        reviewed.push(id);
        return { ok: true };
      },
    });

    const first = await diag.runScheduledDiagnosticianPass({ maxMode1: 2, maxMode2: 0, now });
    const second = await diag.runScheduledDiagnosticianPass({ maxMode1: 2, maxMode2: 0, now });
    const third = await diag.runScheduledDiagnosticianPass({ maxMode1: 2, maxMode2: 0, now });

    expect(first.mode1Reviewed).toHaveLength(2);
    expect(second.mode1Reviewed).toHaveLength(2);
    expect(third.mode1Reviewed).toHaveLength(1);
    // Every conversation exactly once — no repeats, nobody starved.
    expect([...reviewed].sort()).toEqual(["c-a", "c-b", "c-c", "c-d", "c-e"]);
  } finally {
    await root.cleanup();
  }
});

test("a reviewed conversation is skipped until it changes, then reconsidered", async () => {
  const root = useSelfHealTestRoot("mode1-watermark");
  try {
    const now = Date.now();
    await writeChats(root.dir, ["c-a"], now);
    await patchSelfHealConfig({ enabled: true, "diagnostician.scheduled": true });

    const reviewed: string[] = [];
    diag._setDiagnosticianRunnersForTests({
      diagnose: async () => ({ ok: true }),
      mode1: async (id: string) => {
        reviewed.push(id);
        return { ok: true };
      },
    });

    await diag.runScheduledDiagnosticianPass({ maxMode1: 3, maxMode2: 0, now });
    await diag.runScheduledDiagnosticianPass({ maxMode1: 3, maxMode2: 0, now });
    expect(reviewed, "unchanged since its review — nothing new to say about it").toEqual(["c-a"]);

    // The user says something new in it: now it is worth reviewing again.
    const { writeFileSync, utimesSync } = await import("fs");
    const file = join(root.dir, "vfs", "Documents", "Chats", "c-a.json");
    writeFileSync(file, JSON.stringify({ id: "c-a", messages: [{ role: "user", content: "more" }] }), "utf8");
    const touched = now + 60_000;
    utimesSync(file, touched / 1000, touched / 1000);

    // Far enough past the touch that it is idle AGAIN — otherwise this would
    // assert the idleness gate rather than the watermark.
    await diag.runScheduledDiagnosticianPass({ maxMode1: 3, maxMode2: 0, now: touched + 400_000 });
    expect(reviewed).toEqual(["c-a", "c-a"]);
  } finally {
    await root.cleanup();
  }
});

test("a failed review is not watermarked — it is retried next pass", async () => {
  const root = useSelfHealTestRoot("mode1-retry");
  try {
    const now = Date.now();
    await writeChats(root.dir, ["c-a"], now);
    await patchSelfHealConfig({ enabled: true, "diagnostician.scheduled": true });

    let attempts = 0;
    diag._setDiagnosticianRunnersForTests({
      diagnose: async () => ({ ok: true }),
      mode1: async () => {
        attempts += 1;
        return attempts === 1 ? { ok: false, error: "provider blew up" } : { ok: true };
      },
    });

    await diag.runScheduledDiagnosticianPass({ maxMode1: 3, maxMode2: 0, now });
    await diag.runScheduledDiagnosticianPass({ maxMode1: 3, maxMode2: 0, now });
    expect(attempts, "a crashed review must not count as done").toBe(2);
  } finally {
    await root.cleanup();
  }
});

test("a review that keeps failing is retried, but does not starve the queue", async () => {
  // The flaw this pins, found by enabling the job on production: a failed
  // review is deliberately NOT watermarked (it covered nothing), so with
  // ordering by last-SUCCESS a permanently-failing conversation sorts first
  // forever — consuming a slot on every pass while everything behind it is
  // never reviewed at all. On a box with ~100 idle conversations and a cap of
  // 3, three such conversations starve the rest permanently.
  //
  // Both properties must hold at once: it is retried (not silently retired),
  // and it goes to the BACK of the queue after an attempt.
  const root = useSelfHealTestRoot("mode1-starvation");
  try {
    const now = Date.now();
    await writeChats(root.dir, ["c-bad", "c-good1", "c-good2"], now);
    await patchSelfHealConfig({ enabled: true, "diagnostician.scheduled": true });

    const attempts: string[] = [];
    diag._setDiagnosticianRunnersForTests({
      diagnose: async () => ({ ok: true }),
      mode1: async (id: string) => {
        attempts.push(id);
        // c-bad is the 277k-token conversation whose review always goes stuck.
        return id === "c-bad" ? { ok: false, error: "the run looks stuck" } : { ok: true };
      },
    });

    for (let i = 0; i < 3; i++) {
      await diag.runScheduledDiagnosticianPass({ maxMode1: 1, maxMode2: 0, now: now + i });
    }

    expect(attempts.filter((id) => id === "c-bad").length, "the failing one must not hog every slot").toBe(1);
    expect(new Set(attempts), "the healthy conversations must get reviewed").toEqual(
      new Set(["c-bad", "c-good1", "c-good2"]),
    );

    // ...and it is still eligible later, since nothing has covered it.
    await diag.runScheduledDiagnosticianPass({ maxMode1: 1, maxMode2: 0, now: now + 10 });
    expect(attempts.filter((id) => id === "c-bad").length, "a failed review is retried, just not first").toBe(2);
  } finally {
    await root.cleanup();
  }
});
