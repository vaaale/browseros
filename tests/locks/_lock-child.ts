import { appendFileSync } from "fs";

// One BOS process, for the tests that need two (063 SC-001).
//
// Two promises in one process is exactly the case the in-process queue already
// handles, so a test written that way passes against the broken code. Nothing
// short of real OS processes can reproduce a cross-process race — the same
// reason tests/scheduler/_child-worker.ts exists, and it is bundled the same
// way (tests/scheduler/_bundle.ts).
//
// Each mode writes IN/OUT lines to CHILD_MARKER around its critical section.
// Interleaved IN/IN means no exclusion; strict IN…OUT…IN…OUT means there is.
//
// Modes (argv[2]):
//   git-lock      — hold gitLock on CHILD_REPO for CHILD_HOLD_MS
//   conv-write    — one store-level read-modify-write: rate CHILD_MESSAGE in
//                   CHILD_CONVERSATION
//   conv-hold     — take the conversation lock and hold it, so the parent can
//                   watch another process fail or wait
//   run-lease     — take the run lease for CHILD_CONVERSATION and hold it

const mode = process.argv[2];
const marker = process.env.CHILD_MARKER ?? "";
const barrierAt = Number(process.env.CHILD_BARRIER ?? "0");
const holdMs = Number(process.env.CHILD_HOLD_MS ?? "500");
const repo = process.env.CHILD_REPO ?? "";
const conversationId = process.env.CHILD_CONVERSATION ?? "";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const say = (line: string) => appendFileSync(marker, `${line}\n`, "utf8");

async function waitForBarrier(): Promise<void> {
  while (Date.now() < barrierAt) await sleep(2);
}

async function main(): Promise<void> {
  await waitForBarrier();

  if (mode === "git-lock") {
    const { gitLock } = await import("../../src/lib/gitops/lock");
    const release = await gitLock().acquire(repo, `child-${process.pid}`);
    say(`IN ${process.pid}`);
    await sleep(holdMs);
    say(`OUT ${process.pid}`);
    await release();
    return;
  }

  if (mode === "conv-write") {
    // A STORE-LEVEL read-modify-write: `setMessageFeedback` loads the
    // conversation, changes one message, and writes the whole file back.
    //
    // Each child rates a DIFFERENT message, so nothing here is a disagreement
    // about content — two correct writes that must both survive. Without a
    // cross-process lock the second child's load predates the first's write
    // and its whole-file save erases the first rating, silently, leaving a
    // perfectly well-formed file.
    const { setMessageFeedback } = await import("../../src/lib/assistant/conversation-store");
    const target = process.env.CHILD_MESSAGE ?? "";
    say(`IN ${process.pid}`);
    await setMessageFeedback(conversationId, target, { rating: "up", at: Date.now() });
    say(`OUT ${process.pid}`);
    return;
  }

  if (mode === "conv-hold") {
    const { withConversationLock } = await import("../../src/lib/locks/conversation-lock");
    await withConversationLock(conversationId, async () => {
      say(`IN ${process.pid}`);
      await sleep(holdMs);
      say(`OUT ${process.pid}`);
    });
    return;
  }

  if (mode === "run-lease") {
    const { acquireRunLease, releaseRunLease } = await import("../../src/lib/locks/conversation-lock");
    const lease = await acquireRunLease(conversationId);
    say(lease ? `IN ${process.pid}` : `REFUSED ${process.pid}`);
    await sleep(holdMs);
    if (lease) {
      say(`OUT ${process.pid}`);
      await releaseRunLease(lease);
    }
    return;
  }

  throw new Error(`unknown mode ${JSON.stringify(mode)}`);
}

main().catch((err) => {
  say(`ERROR ${process.pid} ${(err as Error).message}`);
  process.exit(1);
});
