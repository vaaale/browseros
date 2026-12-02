// One real chat turn through the product path — startAssistantRun → the agent
// loop → streamModelTurn → the provider (the loopback model stub) — for the
// spec-056 chat tests. The message is plain text, never "@@e2e", so the run
// uses the real model turn, not the scripted e2e provider.

import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent, getAgent } from "../../src/lib/agent/subagents/store";
import { readConversationFile } from "../../src/lib/assistant/conversation-store";
import type { RunEvent } from "../../src/lib/assistant/run-events";
import type { ChatMessage } from "../../src/lib/assistant/messages";

export interface ChatRunOutcome {
  events: RunEvent[];
  /** The persisted transcript after the run settled. */
  messages: ChatMessage[];
  finished: Extract<RunEvent, { type: "run_finished" }> | undefined;
}

/** The fixture agent — created once per data dir: creating an id that exists
 *  is refused (an agent is never silently overwritten), and a test may ask for
 *  it once per turn. */
export async function fixtureAgent(): Promise<string> {
  const existing = await getAgent("model-call-probe");
  if (existing) return existing.id;
  const agent = await createSubAgent({
    name: "Model Call Probe",
    description: "fixture agent for spec 056",
    systemPrompt: "You are a fixture.",
    tools: [],
  });
  return agent.id;
}

export async function runChatTurn(conversationId: string, message: string, agent?: string): Promise<ChatRunOutcome> {
  const agentId = agent ?? (await fixtureAgent());
  const { run } = await startAssistantRun({ conversationId, agentId, message });
  await run.done;
  const file = await readConversationFile(conversationId);
  return {
    events: run.events,
    messages: (file?.messages ?? []) as ChatMessage[],
    finished: run.events.find((e): e is Extract<RunEvent, { type: "run_finished" }> => e.type === "run_finished"),
  };
}

/** The assistant messages the run persisted, in order. */
export function assistantMessages(o: ChatRunOutcome): ChatMessage[] {
  return o.messages.filter((m) => m.role === "assistant");
}
