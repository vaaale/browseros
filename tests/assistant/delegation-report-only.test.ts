// A delegation's result reaches the parent MODEL as its report only — the
// nested card tree is display data.
//
//   npm run test:unit -- tests/assistant/delegation-report-only.test.ts
//
// Reproduction (bos-bosin, 2026-11-26, conversation "OpenSpec AI movie studio
// app"): Build Studio delegated a design review to architect-reviewer. The
// delegation's tool result is "[agent · local] N step(s)\n\n<report>" followed
// by `BOS-NESTED{…}` — every nested tool call WITH ITS FULL OUTPUT (045 US2),
// so the chat can rebuild the child cards after a reload
// (delegate-local.ts: `summary + encodeNested({ events: result.results, … })`).
// The reviewer read source for 143 steps: 2,040,021 characters, of which the
// report was ~15,000. Nothing took the payload out of the model's view, so the
// next request estimated 610,871 tokens against a 249,765 budget; compaction's
// last rung (forceClearAll) blanked every tool result, the newest included,
// and cut the transcript from 368 messages to 24. The agent said the report
// was "elided from context" — twice, after re-running the 40-minute review.
//
// Driven through a real run, the real agent_delegate and the real file_read,
// with only the model stubbed (loopback).

import { test, expect } from "@playwright/test";
import { startModelStub, writeProvider, type StubRequest, type StubReply } from "../agent/_model-stub";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { NESTED_MARKER } from "../../src/lib/agent/nested-events";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";

type Msg = { role: string; content: unknown };
const messagesOf = (req: StubRequest) => ((req.body as { messages?: Msg[] }).messages ?? []);
const text = (m: Msg) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
const systemOf = (req: StubRequest) => messagesOf(req).filter((m) => m.role === "system").map(text).join("\n");
const wholeRequest = (req: StubRequest) => JSON.stringify(req.body);

const BULK = "BULK-SENTINEL ".repeat(20_000); // ~280 KB the sub-agent reads
const REPORT = "REPORT-SENTINEL: the design holds, two findings.";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("delegation-report-only");
});
test.afterEach(async () => {
  await env.cleanup();
});

async function conversation(id: string, agentId: string): Promise<void> {
  await vfs.mkdir(CHATS_DIR);
  await vfs.writeText(conversationPath(id), JSON.stringify({ id, agentId, messages: [] }));
}

test("the parent's model sees the sub-agent's report, never its nested tool output — now and on a later turn", async () => {
  await vfs.writeText("/Documents/bulk.md", BULK);
  const root = await createSubAgent({ name: "Report Root", description: "fixture", systemPrompt: "ROLE-ROOT", tools: ["agent_delegate"] });
  const reviewer = await createSubAgent({ name: "Report Reviewer", description: "fixture", systemPrompt: "ROLE-REVIEWER", tools: ["file_read"] });

  let rootTurn = 0;
  let subTurn = 0;
  const script = (req: StubRequest): StubReply => {
    if (systemOf(req).includes("ROLE-REVIEWER")) {
      subTurn += 1;
      if (subTurn === 1) return { toolCalls: [{ id: "read-1", name: "file_read", arguments: JSON.stringify({ path: "/Documents/bulk.md" }) }] };
      return { text: [REPORT] };
    }
    rootTurn += 1;
    if (rootTurn === 1) return { toolCalls: [{ id: "deleg-1", name: "agent_delegate", arguments: JSON.stringify({ agent: reviewer.id, task: "review the design" }) }] };
    return { text: ["root done"] };
  };
  const stub = await startModelStub(script);
  try {
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
    await conversation("c-report", root.id);
    const first = await startAssistantRun({ conversationId: "c-report", agentId: root.id, message: "review it" });
    await first.run.done;

    // The same run's next turn: the tool result just appended.
    const rootRequests = () => stub.requests.filter((r) => systemOf(r).includes("ROLE-ROOT"));
    const afterDelegation = rootRequests()[1];
    // The symptom on bos-bosin: the result just returned, already blanked.
    expect(wholeRequest(afterDelegation)).not.toContain("output elided to save context");
    expect(wholeRequest(afterDelegation)).toContain("REPORT-SENTINEL");
    expect(wholeRequest(afterDelegation)).not.toContain("BULK-SENTINEL");
    expect(wholeRequest(afterDelegation)).not.toContain(NESTED_MARKER);

    // The chat keeps the full tree — the cards rebuild from it after a reload.
    const stored = JSON.parse(await vfs.readText(conversationPath("c-report"))) as { messages: { role: string; content: string }[] };
    const toolResult = stored.messages.find((m) => m.role === "tool")!;
    expect(toolResult.content).toContain(NESTED_MARKER);
    expect(toolResult.content).toContain("BULK-SENTINEL");

    // A later run rebuilds its context from the stored transcript.
    const second = await startAssistantRun({ conversationId: "c-report", agentId: root.id, message: "and now?" });
    await second.run.done;
    const later = rootRequests().at(-1)!;
    expect(wholeRequest(later)).toContain("REPORT-SENTINEL");
    expect(wholeRequest(later)).not.toContain("BULK-SENTINEL");
  } finally {
    await stub.close();
  }
});
