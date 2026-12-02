// Stopping a reply can KEEP what was written so far — if the caller asks
// (059 FR-024; design §3.11, §8 row 20).
//
//   npm run test:unit -- tests/assistant/keep-partial-on-stop.test.ts
//
// Stopping mid-turn discards the partial reply. That is a RECORDED USER
// DECISION (agent-loop.ts's header, 2026-07-11: "the transcript ends at the
// last completed message"), and it stays the default — the first test here
// asserts exactly that, and must pass both before and after the option exists.
//
// Role-play needs the opposite: a character's half-finished line is still part
// of the scene, and throwing it away loses what the user already read. So it is
// an OPTION, not a reversal.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { loadConversationMessages } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("keep-partial");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `keep-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

/** A reply that streams slowly enough to be stopped mid-flight. */
const SLOW = `@@e2e ${JSON.stringify({ turns: [{ text: "The door opens and behind it is a long stair", deltas: 8, delayMs: 40 }] })}`;

/** Start a run and stop it at its FIRST text delta — from the run's own event,
 *  as it is emitted. This used to poll `run.events` and then cancel: under a
 *  loaded machine the 320 ms reply finished between two polls, was saved
 *  whole, and the first test failed on a transcript that was right for a
 *  reply nobody stopped. The run signals; the test no longer guesses a window. */
async function stopMidReply(conversationId: string, agentId: string, keepPartialOnStop?: boolean) {
  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    message: SLOW,
    ...(keepPartialOnStop === undefined ? {} : { keepPartialOnStop }),
  });
  let stoppedAtDelta = false;
  const off = runManager().subscribe(run, 0, (e) => {
    if (e.type !== "text_delta" || stoppedAtDelta) return;
    stoppedAtDelta = true;
    runManager().cancel(run.id);
  });
  await run.done;
  off();
  expect(stoppedAtDelta, "the run streamed text before it ended").toBe(true);
  return run;
}

test("by default a stopped reply is discarded — the 2026-07-11 decision stands", async () => {
  const agentId = await agent();
  const conversationId = `c-keep-off-${seq}`;

  await stopMidReply(conversationId, agentId);

  const after = await loadConversationMessages(conversationId);
  expect(after.filter((m) => m.role === "assistant"), "the transcript ends at the last completed message").toHaveLength(0);
  expect(after.filter((m) => m.role === "user")).toHaveLength(1);
});

test("with the option, the partial text is kept as the reply", async () => {
  const agentId = await agent();
  const conversationId = `c-keep-on-${seq}`;

  await stopMidReply(conversationId, agentId, true);

  const after = await loadConversationMessages(conversationId);
  const reply = after.find((m) => m.role === "assistant");
  expect(reply, "what the user already read is part of the story").toBeTruthy();
  expect(reply!.content!.length).toBeGreaterThan(0);
  expect("The door opens and behind it is a long stair").toContain(reply!.content!);
  expect(reply!.createdAt).toBeTruthy();
});

test("nothing is persisted when the stop lands before any text", async () => {
  const agentId = await agent();
  const conversationId = `c-keep-empty-${seq}`;

  const { run } = await startAssistantRun({ conversationId, agentId, message: SLOW, keepPartialOnStop: true });
  runManager().cancel(run.id);
  await run.done;

  const after = await loadConversationMessages(conversationId);
  expect(after.filter((m) => m.role === "assistant"), "an empty reply is not a reply").toHaveLength(0);
});
