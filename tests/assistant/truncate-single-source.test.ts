// Exactly ONE thing cuts a transcript (059 FR-020, FR-021, SC-003, SC-004;
// design §3.8, §8 rows 12, 13, 14).
//
//   npm run test:unit -- tests/assistant/truncate-single-source.test.ts
//
// There were two, with different rules and neither reusable:
//   - truncateForEdit (messages.ts, now deleted) cut an in-MEMORY array from the last user
//     message, inside a run;
//   - deleteLastTurn (conversation-store.ts) cut the FILE from the last user
//     message, refusing while a run was active.
// An item needs a third caller, which would have made three. Neither cancelled
// a run and waited for it, and neither told anything that a cut had happened.
//
// The ordering in `"cancel"` is the whole point. The loop holds the transcript
// in memory and saves the WHOLE array at every step, so cutting while a run is
// still settling lets its next save put the removed messages straight back —
// the rating-shaped race the store's own comment describes. Cancel, WAIT for
// it to settle, then cut.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  ActiveRunError,
  loadConversationMessages,
  saveConversationMessages,
  truncateAt,
} from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");

const story = (): ChatMessage[] => [
  { id: "u1", role: "user", content: "one" },
  { id: "a1", role: "assistant", content: "first reply" },
  { id: "u2", role: "user", content: "two" },
  { id: "a2", role: "assistant", content: "second reply" },
];

test("there is one cut, and the old callers go through it", () => {
  // This test used to assert the loop STILL called truncateForEdit, "the pure
  // array helper" — which pinned the second cut path in place: the loop sliced
  // its in-memory copy and saved it, so an edit-resubmit (Regenerate included)
  // was a cut no observer heard about (tests/assistant/item-truncate-observer
  // .test.ts). Now nothing but truncateAt shortens a transcript.
  const store = readFileSync(join(ROOT, "src/lib/assistant/conversation-store.ts"), "utf8");
  expect(store, "deleteLastTurn must route through the one cut").toMatch(/deleteLastTurn[\s\S]{0,600}truncateAt/);

  const startRun = readFileSync(join(ROOT, "src/lib/assistant/start-run.ts"), "utf8");
  expect(startRun, "edit-resubmit must route through the one cut").toMatch(/truncateAt\(opts\.conversationId, cutFrom/);

  const loop = readFileSync(join(ROOT, "src/lib/assistant/agent-loop.ts"), "utf8");
  expect(loop, "the loop must not cut a transcript").not.toMatch(/truncateForEdit|messages\.slice\(0, at \+ 1\)/);
});

test("it removes the message and everything after it, and says which", async () => {
  const { cleanup } = useTestDataDir("trunc-basic");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());

    const { removedIds, messages } = await truncateAt("c-trunc", "u2", { ifRunning: "refuse" });

    expect(removedIds).toEqual(["u2", "a2"]);
    expect(messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect((await loadConversationMessages("c-trunc")).map((m) => m.id)).toEqual(["u1", "a1"]);
  } finally {
    await cleanup();
  }
});

test('"refuse" keeps today\'s 409 while a run is active', async () => {
  const { cleanup } = useTestDataDir("trunc-refuse");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());
    const run = runManager().create("c-trunc", "assistant");
    try {
      await expect(truncateAt("c-trunc", "u2", { ifRunning: "refuse" })).rejects.toThrow(ActiveRunError);
      expect(await loadConversationMessages("c-trunc"), "nothing cut").toHaveLength(4);
    } finally {
      runManager().finish(run, "done");
    }
  } finally {
    await cleanup();
  }
});

// ── The gate (design §8 row 13) ─────────────────────────────────────────────

test('"cancel" settles the run BEFORE cutting, so nothing is re-added', async () => {
  const { cleanup } = useTestDataDir("trunc-cancel");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());
    const run = runManager().create("c-trunc", "assistant");

    // A run that is mid-turn: it will save the whole array it holds in memory
    // when it settles. If the cut happens first, this save puts u2/a2 back.
    let settled = false;
    run.done = (async () => {
      await new Promise((r) => setTimeout(r, 60));
      await saveConversationMessages("c-trunc", "assistant", story());
      settled = true;
    })();

    const { removedIds } = await truncateAt("c-trunc", "u2", { ifRunning: "cancel" });

    expect(settled, "the cut must not happen until the run has settled").toBe(true);
    expect(removedIds).toEqual(["u2", "a2"]);
    const after = await loadConversationMessages("c-trunc");
    expect(after.map((m) => m.id), "the settling run must not resurrect the removed messages").toEqual(["u1", "a1"]);

    runManager().finish(run, "done");
  } finally {
    await cleanup();
  }
});

// ── Edge cases (row 14) ─────────────────────────────────────────────────────

test("a second, concurrent truncation is a no-op — not an error", async () => {
  const { cleanup } = useTestDataDir("trunc-concurrent");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());

    const [first, second] = await Promise.all([
      truncateAt("c-trunc", "u2", { ifRunning: "refuse" }),
      truncateAt("c-trunc", "u2", { ifRunning: "refuse" }),
    ]);

    const cuts = [first, second];
    expect(cuts.filter((r) => r.removedIds.length > 0)).toHaveLength(1);
    expect(cuts.filter((r) => r.removedIds.length === 0)).toHaveLength(1);
    for (const r of cuts) expect(r.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
  } finally {
    await cleanup();
  }
});

test("a cancelled run that settles by FAILING still gets cut", async () => {
  const { cleanup } = useTestDataDir("trunc-failed-run");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());
    const run = runManager().create("c-trunc", "assistant");
    run.done = Promise.reject(new Error("the model provider gave up"));
    // This rejection is the fixture's own, and the point of the test is that
    // truncateAt does not propagate it. Attach a handler so node does not call
    // it unhandled, and assert it is the one we made.
    run.done.catch((err: Error) => {
      expect(err.message).toBe("the model provider gave up");
    });

    const { removedIds } = await truncateAt("c-trunc", "u2", { ifRunning: "cancel" });
    expect(removedIds, '"settled" means settled, however it ended').toEqual(["u2", "a2"]);

    runManager().finish(run, "done");
  } finally {
    await cleanup();
  }
});

test("an unknown message id cuts nothing", async () => {
  const { cleanup } = useTestDataDir("trunc-unknown");
  try {
    await saveConversationMessages("c-trunc", "assistant", story());
    const { removedIds, messages } = await truncateAt("c-trunc", "no-such-id", { ifRunning: "refuse" });
    expect(removedIds).toEqual([]);
    expect(messages).toHaveLength(4);
  } finally {
    await cleanup();
  }
});
