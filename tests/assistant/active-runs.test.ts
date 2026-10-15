// 049-chat-steering US2 — the conversation list's live running indicator and
// the background-run finish notification.
//
//   npm run test:unit -- tests/assistant/active-runs.test.ts
//
// What this guards: the engine has always run N conversations concurrently, so
// the only thing that can be wrong here is the SURFACING. Two ways it goes
// wrong, both reproduced below:
//   - sourcing "is it running?" from the run event stream the viewer is
//     attached to — which by construction cannot see a conversation the viewer
//     left, i.e. exactly the ones the dot and the toast exist for;
//   - raising a finish notification for the conversation the user is staring
//     at, which the spec's edge-case list calls out as suppressed.
//
// The module is a page-scoped singleton on purpose (one poll per page, not one
// per mounted row), so each case resets it.

import { test } from "@playwright/test";
import { strict as assert } from "node:assert";

import {
  _applyScanForTests,
  _resetActiveRunsForTests,
  dismissFinish,
  getActiveRunConversations,
  getBackgroundFinishes,
  isViewing,
  markViewing,
  noteRunFinished,
  noteRunStarted,
  subscribeActiveRuns,
} from "../../src/lib/assistant/client/active-runs";

const scan = (rows: { runId: string; conversationId: string }[]) => _applyScanForTests(rows);

test.beforeEach(() => _resetActiveRunsForTests());
test.afterEach(() => _resetActiveRunsForTests());

test.describe("049 FR-012 — which conversations are running", () => {
  test("every conversation in the server's active set is reported as running", () => {
    scan([
      { runId: "r1", conversationId: "c1" },
      { runId: "r2", conversationId: "c2" },
    ]);
    assert.deepEqual([...getActiveRunConversations()].sort(), ["c1", "c2"]);
  });

  test("the indicator clears when the run leaves the set", () => {
    scan([{ runId: "r1", conversationId: "c1" }]);
    assert.equal(getActiveRunConversations().has("c1"), true);
    scan([]);
    assert.equal(getActiveRunConversations().has("c1"), false);
  });

  test("an attached viewer flips its own conversation without waiting for a poll", () => {
    const stopViewing = markViewing("c1");
    noteRunStarted("c1", "r1");
    assert.equal(getActiveRunConversations().has("c1"), true, "the dot appears on send, not up to a poll later");
    noteRunFinished("c1", "r1");
    assert.equal(getActiveRunConversations().has("c1"), false, "and clears on run_finished (FR-012)");
    stopViewing();
  });

  test("a stale run_finished for a run that was already replaced is ignored", () => {
    noteRunStarted("c1", "r1");
    noteRunFinished("c1", "r-old");
    assert.equal(getActiveRunConversations().has("c1"), true, "the CURRENT run must not be cleared by an old event");
  });

  test("subscribers are notified when the set changes", () => {
    // Subscribing is what starts the poll; stub the one call it makes so this
    // test does not log a (correctly handled) relative-URL failure under node.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ activeRuns: [] }), { headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      let notifications = 0;
      const unsubscribe = subscribeActiveRuns(() => {
        notifications++;
      });
      const before = notifications;
      scan([{ runId: "r1", conversationId: "c1" }]);
      assert.ok(notifications > before, "a change must reach the conversation list");
      unsubscribe();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test.describe("049 FR-013 — the background finish notification", () => {
  test("a run that finishes while its conversation is not on screen raises exactly one notification", () => {
    scan([{ runId: "r1", conversationId: "c1" }]);
    scan([]);

    const finishes = getBackgroundFinishes();
    assert.equal(finishes.length, 1, "SC-005: exactly one");
    assert.equal(finishes[0].conversationId, "c1");

    // A further poll with the same (empty) set must not re-raise it.
    scan([]);
    assert.equal(getBackgroundFinishes().length, 1);
  });

  test("it is suppressed for the conversation the user is actively viewing", () => {
    const stopViewing = markViewing("c1");
    assert.equal(isViewing("c1"), true);

    scan([{ runId: "r1", conversationId: "c1" }]);
    scan([]);
    assert.equal(getBackgroundFinishes().length, 0, "the user can already see it complete");

    // Navigate away; the NEXT background completion in it does notify.
    stopViewing();
    scan([{ runId: "r2", conversationId: "c1" }]);
    scan([]);
    assert.equal(getBackgroundFinishes().length, 1);
  });

  test("two embedders showing the same conversation both have to leave before it is background", () => {
    // The Assistant app and Build Studio can legitimately show one conversation;
    // the first to unmount must not cancel the other's claim.
    const releaseA = markViewing("c1");
    const releaseB = markViewing("c1");
    releaseA();
    assert.equal(isViewing("c1"), true, "still on screen in the other embedder");
    releaseB();
    assert.equal(isViewing("c1"), false);
  });

  test("a run_finished seen on a stream the user has navigated AWAY from still notifies", () => {
    // `attachToRun` keeps tailing after the user switches conversations, so this
    // path fires for background runs — and it removes the entry, which means the
    // poll's diff can no longer report it. If it stayed silent, FR-013 would be
    // suppressed for exactly the conversations it exists for.
    noteRunStarted("c1", "r1");
    noteRunFinished("c1", "r1");
    assert.deepEqual(getBackgroundFinishes().map((f) => f.conversationId), ["c1"]);

    // …and a poll arriving after it does not raise a second one (SC-005).
    scan([]);
    assert.equal(getBackgroundFinishes().length, 1);
  });

  test("the same run reported finished by BOTH the stream and the poll notifies once", () => {
    scan([{ runId: "r1", conversationId: "c1" }]);
    scan([]); // the poll gets there first
    noteRunFinished("c1", "r1"); // the stream follows
    assert.equal(getBackgroundFinishes().length, 1);
  });

  test("a notification is raised for a conversation this page never attached to", () => {
    // The whole point: nothing here ever saw c9's event stream.
    scan([{ runId: "r9", conversationId: "c9" }]);
    scan([]);
    assert.deepEqual(getBackgroundFinishes().map((f) => f.conversationId), ["c9"]);
  });

  test("a run replaced by a different run in the same conversation still counts as finished", () => {
    scan([{ runId: "r1", conversationId: "c1" }]);
    scan([{ runId: "r2", conversationId: "c1" }]);
    assert.deepEqual(getBackgroundFinishes().map((f) => f.id), ["r1"]);
    assert.equal(getActiveRunConversations().has("c1"), true, "…and the new run keeps the dot lit");
  });

  test("dismiss removes exactly the dismissed notification", () => {
    scan([
      { runId: "r1", conversationId: "c1" },
      { runId: "r2", conversationId: "c2" },
    ]);
    scan([]);
    assert.equal(getBackgroundFinishes().length, 2);
    dismissFinish("r1");
    assert.deepEqual(getBackgroundFinishes().map((f) => f.id), ["r2"]);
  });
});
