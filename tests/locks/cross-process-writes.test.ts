// Two processes writing one conversation lose nothing (063 FR-002, FR-004,
// FR-005, SC-001, SC-003; design §3, §8 rows 1–4).
//
//   npm run test:unit -- tests/locks/cross-process-writes.test.ts
//
// Conversations are shared between processes ON PURPOSE: `src/os/vfs.ts` roots
// `Documents/Chats` in canonical data so that history written while viewing a
// preview survives that preview's clone being deleted, and 059 made the same
// choice for an item's conversations. The in-process write queue orders every
// writer inside one process and says so in its own comment — it cannot order
// two.
//
// Every writer in `conversation-store.ts` is load → modify → WHOLE-FILE write.
// Two processes interleaving at that granularity do not merge: the later
// writer's copy wins entirely, and whatever the other wrote in between is
// gone, silently, with the file looking perfectly well-formed afterwards.
//
// REAL PROCESSES. Two promises in one process is the case the queue already
// handles, so a test written that way passes against the broken code.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { runTwoProcesses, markerLines, overlapped } from "./_two-processes";

const CONVERSATION = "c-cross-process";

function chatFile(dir: string): string {
  return path.join(dir, "vfs", "Documents", "Chats", `${CONVERSATION}.json`);
}

/** Ids of the messages that ended up carrying a rating. */
function ratedIds(dir: string): string[] {
  const file = chatFile(dir);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { messages?: { id: string; feedback?: unknown }[] };
  return (parsed.messages ?? []).filter((m) => m.feedback).map((m) => m.id);
}

/** A conversation with one message per child, so each has its own to rate. */
function seed(dir: string, count: number): string[] {
  const ids = Array.from({ length: count }, (_, i) => `m${i}`);
  mkdirSync(path.dirname(chatFile(dir)), { recursive: true });
  writeFileSync(
    chatFile(dir),
    JSON.stringify({
      id: CONVERSATION,
      title: "cross process",
      agentId: "assistant",
      messages: ids.map((id) => ({ id, role: "assistant", content: id })),
    }),
    "utf8",
  );
  return ids;
}

test("two processes writing one conversation both land", async () => {
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-writes");
  const ids = seed(dir, 2);

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-write",
    count: 2,
    env: (i) => ({ CHILD_CONVERSATION: CONVERSATION, CHILD_MESSAGE: ids[i] }),
  });
  try {
    await run.settle();

    // Both children ran — otherwise "nothing was lost" is true vacuously.
    expect(markerLines(run.marker).filter((l) => l.startsWith("IN "))).toHaveLength(2);

    // SC-001. Two correct writes to DIFFERENT messages: no disagreement about
    // content, nothing to merge, and both must survive. Without the lock, the
    // second child's load predates the first's write and its whole-file save
    // erases the first rating — silently, leaving a well-formed file.
    expect(ratedIds(dir).sort()).toEqual([...ids].sort());
  } finally {
    run.kill();
    await cleanup();
  }
});

test("the READ is inside the lock, not just the write", async () => {
  // The distinction the whole design turns on. A lock held around the write
  // alone serialises the writes and still loses the data: A reads, B reads,
  // A writes, B writes B's copy of what A had before A's change.
  //
  // Four processes rather than two, so a lock covering only the write would
  // have to get lucky four times rather than twice.
  test.setTimeout(120_000);
  const { dir, cleanup } = useTestDataDir("cross-process-read-inside");
  const ids = seed(dir, 4);

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-write",
    count: 4,
    env: (i) => ({ CHILD_CONVERSATION: CONVERSATION, CHILD_MESSAGE: ids[i] }),
  });
  try {
    await run.settle();
    expect(markerLines(run.marker).filter((l) => l.startsWith("IN "))).toHaveLength(4);
    expect(ratedIds(dir).sort()).toEqual([...ids].sort());
  } finally {
    run.kill();
    await cleanup();
  }
});

test("two processes never hold one conversation's lock at once", async () => {
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-exclusive");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-hold",
    count: 2,
    holdMs: 400,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await run.settle();
    const lines = markerLines(run.marker);
    expect(lines.filter((l) => l.startsWith("IN "))).toHaveLength(2);
    expect(overlapped(lines), `both processes were inside at once:\n${lines.join("\n")}`).toBe(false);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("a blocked write FAILS, naming the holder", async () => {
  // C-1: not an indefinite wait. An indefinite one is indistinguishable at the
  // UI from BOS having hung, and a holder whose heartbeat looks fresh but is
  // not would make the conversation permanently unwritable.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-busy");

  // One child holds for longer than the caller's wait.
  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-hold",
    count: 1,
    holdMs: 4_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    // Wait until the child is genuinely inside, rather than racing it.
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);

    const { withConversationLock, ConversationBusyError } = await import("../../src/lib/locks/conversation-lock");
    const err = await withConversationLock(CONVERSATION, async () => "never", 300).catch((e: Error) => e);

    expect(err).toBeInstanceOf(ConversationBusyError);
    // Named, so the user can see WHO — a failure that says only "busy" sends
    // them looking in the wrong process.
    expect((err as Error).message).toContain(String(run.children[0].proc.pid));
    expect((err as Error).message).toContain(CONVERSATION);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("a KILLED holder's conversation becomes writable again", async () => {
  // SC-003, AS4.1. The release is in a `finally`, which covers a throw and not
  // a SIGKILL — so the staleness window is the layer that matters here, and it
  // is the only one that can.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-killed");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-hold",
    count: 1,
    holdMs: 60_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);
    run.kill();
    await Promise.all(run.children.map((c) => c.exited));

    const { withConversationLock } = await import("../../src/lib/locks/conversation-lock");
    // A dead PID on this host is reclaimable immediately — no need to wait out
    // the heartbeat window, which is what makes "no restart needed" true in
    // practice rather than in principle.
    const out = await withConversationLock(CONVERSATION, async () => "mine now", 5_000);
    expect(out).toBe("mine now");
  } finally {
    run.kill();
    await cleanup();
  }
});

// ── single process: unchanged, and no lock on the read path ─────────────────

test("reads take no lock", async () => {
  // SC-005, §5. Reads are frequent — every poll, every render — and do not
  // need ordering: `writeFileAtomic`'s temp + rename means a reader sees
  // either the old file or the new one, never a torn one. That property
  // predates 063 and is preserved, not added.
  //
  // Asserted by reading WHILE another process holds the write lock: if the
  // read took it, this would block until the holder let go.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-read-free");
  seed(dir, 1);

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-hold",
    count: 1,
    holdMs: 4_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);

    const { loadConversationMessages } = await import("../../src/lib/assistant/conversation-store");
    const started = Date.now();
    const messages = await loadConversationMessages(CONVERSATION);
    const took = Date.now() - started;

    expect(messages.map((m) => m.id)).toEqual(["m0"]);
    expect(took, `the read waited ${took}ms — it is taking the write lock`).toBeLessThan(1_000);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("one process: a write costs one lock round trip, and nothing changes", async () => {
  // FR-011. The point is that the cost is BOUNDED, not that it is zero: with
  // one process you cannot know you are alone, so the lock is still taken.
  const { dir, cleanup } = useTestDataDir("single-process-cost");
  try {
    seed(dir, 1);
    const { setMessageFeedback, loadConversationMessages } = await import("../../src/lib/assistant/conversation-store");

    const started = Date.now();
    for (let i = 0; i < 20; i++) await setMessageFeedback(CONVERSATION, "m0", { rating: "up", at: i });
    const perWrite = (Date.now() - started) / 20;

    expect((await loadConversationMessages(CONVERSATION))[0].feedback?.at).toBe(19);
    // Generous on purpose: this is a regression guard against the lock
    // becoming a sleep or a retry storm, not a benchmark (those live in
    // tests/benchmarks/, which has the machine to itself).
    expect(perWrite, `${perWrite}ms per write`).toBeLessThan(100);
  } finally {
    await cleanup();
  }
});

test("a TRUNCATION takes the lock too — it is a read-modify-write like every other", async () => {
  // `truncateAt` (059 FR-020) — the one cut, behind Regenerate, edit-resubmit,
  // DELETE …/messages and an item's `sdk.conversations.truncate` — read the
  // file and wrote it back inside the in-process queue ONLY, the one writer in
  // conversation-store.ts that 063 did not put under `withConversationLock`.
  // A cut in one process could therefore erase what another process wrote
  // between its read and its write.
  //
  // Asserted without a clock: while another process holds the lock, a locked
  // cut either waits for the release or fails naming the holder. The unlocked
  // one completed INSIDE the hold.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("cross-process-truncate");
  seed(dir, 2);
  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "conv-hold",
    count: 1,
    holdMs: 4_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);

    const { truncateAt } = await import("../../src/lib/assistant/conversation-store");
    const { ConversationBusyError } = await import("../../src/lib/locks/conversation-lock");
    const outcome = await truncateAt(CONVERSATION, "m1", { ifRunning: "refuse" }).then(
      () => (markerLines(run.marker).some((l) => l.startsWith("OUT ")) ? "after the release" : "INSIDE another process's hold"),
      (err: unknown) => (err instanceof ConversationBusyError ? "refused, naming the holder" : err),
    );
    expect(["after the release", "refused, naming the holder"]).toContain(outcome);
  } finally {
    run.kill();
    await cleanup();
  }
});
