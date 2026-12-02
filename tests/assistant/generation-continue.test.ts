// A run can EXTEND the last reply instead of answering a new message
// (059 FR-022, FR-022a; design §3.9, §8 rows 15, 16, 18).
//
//   npm run test:unit -- tests/assistant/generation-continue.test.ts
//
// Every turn appended a user message — `runAgentLoop` has no other entry. So
// "go on" was impossible: the model could only be asked again, which puts a
// fake user turn in the transcript and starts a new reply instead of
// lengthening the one that stopped short.
//
// `generation` is a NEW field, not a new `mode`: `mode` means DELIVERY (049's
// "steer"), and the two are independent questions — 060's hooks read them
// separately. A request that answers both is a caller bug, so steer +
// generation is a 400 rather than a silently-resolved precedence rule.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("generation-continue");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `gen-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const script = (text: string) => `@@e2e ${JSON.stringify({ turns: [{ text }] })}`;

/** A transcript whose last message is an assistant reply that stops short. */
async function stoppedShort(conversationId: string, agentId: string, more: string): Promise<void> {
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: script(more), createdAt: 1700000000000 },
    { id: "a1", role: "assistant", content: "The door opens and", createdAt: 1700000001000 },
  ];
  await saveConversationMessages(conversationId, agentId, messages);
}

test("continue extends the last reply, appending no user message", async () => {
  const agentId = await agent();
  const conversationId = `c-cont-${seq}`;
  await stoppedShort(conversationId, agentId, " behind it is a stair.");

  const { run } = await startAssistantRun({ conversationId, agentId, generation: "continue" });
  await run.done;

  const after = await loadConversationMessages(conversationId);
  expect(after.filter((m) => m.role === "user"), "no new user turn").toHaveLength(1);
  expect(after.filter((m) => m.role === "assistant"), "the SAME reply, longer").toHaveLength(1);

  const reply = after.find((m) => m.role === "assistant")!;
  expect(reply.id, "it is the same message").toBe("a1");
  expect(reply.content).toBe("The door opens and behind it is a stair.");
  expect(reply.createdAt, "it was begun when it was begun").toBe(1700000001000);
});

test("continue offers the model no tools", async () => {
  const agentId = await agent();
  const conversationId = `c-cont-tools-${seq}`;
  await stoppedShort(conversationId, agentId, " more.");

  const { run } = await startAssistantRun({ conversationId, agentId, generation: "continue" });
  await run.done;

  // A continue is a text completion, not a turn that may act.
  const offered = run.events.filter((e) => e.type === "tool_call");
  expect(offered).toHaveLength(0);
});

test("continue is refused when the last message is not an assistant reply", async () => {
  const agentId = await agent();
  const conversationId = `c-cont-bad-${seq}`;
  // A user message last: there is nothing to extend.
  await saveConversationMessages(conversationId, agentId, [{ id: "u1", role: "user", content: script("x") }]);

  await expect(startAssistantRun({ conversationId, agentId, generation: "continue" })).rejects.toThrow(
    /nothing to (extend|continue)/i,
  );
  expect(await loadConversationMessages(conversationId), "and nothing was written").toHaveLength(1);
});

test("continue on an empty conversation is refused too", async () => {
  const agentId = await agent();
  await expect(
    startAssistantRun({ conversationId: `c-cont-empty-${seq}`, agentId, generation: "continue" }),
  ).rejects.toThrow(/nothing to (extend|continue)/i);
});

test("delivery and generation are different questions — steer + generation is a 400", async () => {
  const agentId = await agent();
  const conversationId = `c-cont-both-${seq}`;
  await stoppedShort(conversationId, agentId, " more.");

  await expect(
    startAssistantRun({ conversationId, agentId, message: script("x"), mode: "steer", generation: "continue" }),
  ).rejects.toThrow(/mode|generation/i);
});
