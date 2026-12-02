// A run can answer a one-off question WITHOUT writing anything down
// (059 FR-022, FR-022a; design §3.9, §8 rows 17, 18).
//
//   npm run test:unit -- tests/assistant/generation-draft.test.ts
//
// Everything the loop produced was persisted, because the loop IS the
// transcript's writer. So an item that wants to ask the model about a scene —
// "what would this character notice here?" — had no way to do it without
// putting both the question and the answer into the user's story.
//
// A draft streams to the caller and persists NOTHING: the test asserts the
// conversation file is byte-identical before and after, which is the only
// assertion that cannot be satisfied by a tidy-up afterwards.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { runManager } from "../../src/lib/assistant/run-manager";
import * as vfs from "../../src/os/vfs";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("generation-draft");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `draft-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const script = (text: string) => `@@e2e ${JSON.stringify({ turns: [{ text }] })}`;
const story = (): ChatMessage[] => [
  { id: "u1", role: "user", content: "one" },
  { id: "a1", role: "assistant", content: "a reply" },
];

async function raw(conversationId: string): Promise<string> {
  const loc = await conversationLocation(conversationId);
  return loc.kind === "vfs" ? vfs.readText(loc.path) : fs.readFile(loc.path, "utf8");
}

test("a draft persists NOTHING — the file is byte-identical", async () => {
  const agentId = await agent();
  const conversationId = `c-draft-${seq}`;
  await saveConversationMessages(conversationId, agentId, story());
  const before = await raw(conversationId);

  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    generation: "draft",
    instruction: script("what would she notice here?"),
  });
  await run.done;

  expect(await raw(conversationId), "a draft must leave no trace in the story").toBe(before);
});

test("its text still reaches the caller", async () => {
  const agentId = await agent();
  const conversationId = `c-draft-text-${seq}`;
  await saveConversationMessages(conversationId, agentId, story());

  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    generation: "draft",
    instruction: script("the smell of rain"),
  });
  await run.done;

  const text = run.events
    .filter((e) => e.type === "text_delta")
    .map((e) => (e as { delta: string }).delta)
    .join("");
  expect(text).toContain("the smell of rain");
});

test("a draft offers no tools", async () => {
  const agentId = await agent();
  const conversationId = `c-draft-tools-${seq}`;
  await saveConversationMessages(conversationId, agentId, story());

  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    generation: "draft",
    instruction: script("x"),
  });
  await run.done;
  expect(run.events.filter((e) => e.type === "tool_call")).toHaveLength(0);
});

test("a draft may run while a normal reply is in flight", async () => {
  // It appends nothing and persists nothing, so there is no write to race
  // (Clarify). The ordinary ActiveRunError does not apply.
  const agentId = await agent();
  const conversationId = `c-draft-concurrent-${seq}`;
  await saveConversationMessages(conversationId, agentId, story());

  const live = runManager().create(conversationId, agentId);
  try {
    const { run } = await startAssistantRun({
      conversationId,
      agentId,
      generation: "draft",
      instruction: script("alongside"),
    });
    await run.done;
    expect(run.status).not.toBe("failed");
  } finally {
    runManager().finish(live, "done");
  }
});

test("keepPartialOnStop with a draft is a 400 — there is nothing to keep", async () => {
  const agentId = await agent();
  const conversationId = `c-draft-keep-${seq}`;
  await saveConversationMessages(conversationId, agentId, story());

  await expect(
    startAssistantRun({
      conversationId,
      agentId,
      generation: "draft",
      instruction: script("x"),
      keepPartialOnStop: true,
    }),
  ).rejects.toThrow(/keepPartialOnStop|draft/i);
});
