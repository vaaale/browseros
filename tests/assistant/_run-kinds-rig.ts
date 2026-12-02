// One turn of EVERY run kind BOS has — chat, named / ephemeral / surface
// delegation, headless — through the real starters (startAssistantRun, the
// agent_delegate tool, runSubAgent) against the loopback model stub, in a
// conversation with an active feature branch and spoken replies on. Spec 057
// design §8 row 13: what each run kind's model request carries is the
// behavioural record of where BOS's own hook sets reach.
//
// Each run's agent has a role marker in its system prompt, so every recorded
// request can be attributed to its run kind; each run calls one tool that does
// not exist (`missing_tool_<kind>`), so an afterToolCall hook can be attributed
// the same way.

import { startModelStub, writeProvider, type ModelStub, type StubRequest, type StubReply } from "../agent/_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";
import { saveVoiceConfig } from "../../src/lib/voice/config";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";
// The runs route registers the voice-mode run-hook set when it loads, exactly
// as in the product (src/app/api/assistant/runs/route.ts).
import "../../src/app/api/assistant/runs/route";

export const RUN_KINDS = ["chat", "named", "ephemeral", "surface", "headless"] as const;
export type RunKindProbe = (typeof RUN_KINDS)[number];

const marker = (kind: RunKindProbe) => `ROLE-${kind.toUpperCase()}`;

export const FEATURE_BRANCH_TEXT = "## Active feature branch";
export const VOICE_MODE_TEXT = "[VOICE MODE: active";

function systemOf(req: StubRequest): string {
  const body = req.body as { system?: unknown; messages?: { role: string; content: unknown }[]; instructions?: unknown };
  const parts: unknown[] = [body.system, body.instructions, ...(body.messages ?? []).filter((m) => m.role === "system").map((m) => m.content)];
  return parts
    .flatMap((p) => (Array.isArray(p) ? p.map((x) => (x as { text?: string }).text ?? "") : [p]))
    .filter((p): p is string => typeof p === "string")
    .join("\n");
}

const kindOf = (req: StubRequest) => RUN_KINDS.find((k) => systemOf(req).includes(marker(k)));
const answersAToolResult = (req: StubRequest) =>
  ((req.body as { messages?: { role: string }[] }).messages ?? []).some((m) => m.role === "tool");

export interface RunKindsOutcome {
  /** The system prompt of each run kind's first model request. */
  systemPrompt: Record<RunKindProbe, string>;
  stub: ModelStub;
}

/** Runs every kind once. `dataDir` is the test's sandboxed data dir. */
export async function runEveryRunKind(dataDir: string): Promise<RunKindsOutcome> {
  const conversationId = "c-run-kinds";
  const root = await createSubAgent({ name: "Run Kinds Root", description: "fixture", systemPrompt: marker("chat"), tools: ["agent_delegate"] });
  const named = await createSubAgent({ name: "Run Kinds Named", description: "fixture", systemPrompt: marker("named"), tools: [] });
  const headless = await createSubAgent({ name: "Run Kinds Headless", description: "fixture", systemPrompt: marker("headless"), tools: [] });

  const script = (req: StubRequest): StubReply => {
    if (answersAToolResult(req)) return { text: ["done"] };
    const kind = kindOf(req);
    if (kind === "chat") {
      return {
        toolCalls: [
          { id: "call-chat", name: "missing_tool_chat", arguments: "{}" },
          { id: "call-named", name: "agent_delegate", arguments: JSON.stringify({ agent: named.id, task: "go" }) },
          {
            id: "call-ephemeral",
            name: "agent_delegate",
            arguments: JSON.stringify({ ephemeralName: "Run Kinds Ephemeral", ephemeralType: "local", ephemeralSystemPrompt: marker("ephemeral"), task: "go" }),
          },
          { id: "call-surface", name: "agent_delegate", arguments: JSON.stringify({ agent: "run-kinds-surface", task: "go" }) },
        ],
      };
    }
    if (!kind) throw new Error(`a model request from no known run kind: ${systemOf(req).slice(0, 200)}`);
    return { toolCalls: [{ id: `call-${kind}-missing`, name: `missing_tool_${kind}`, arguments: "{}" }] };
  };
  const stub = await startModelStub(script);
  writeProvider(dataDir, { provider: "openai-compatible", baseUrl: stub.openaiBase });

  await saveVoiceConfig({ voiceOutput: "audio" });
  await vfs.mkdir(CHATS_DIR);
  await vfs.writeText(
    conversationPath(conversationId),
    JSON.stringify({ id: conversationId, agentId: root.id, activeFeatureBranch: "bos/testfixture-hook-reach", messages: [] }),
  );

  const { run } = await startAssistantRun({
    conversationId,
    agentId: root.id,
    message: "start",
    surfaceAgents: [
      { id: "run-kinds-surface", windowId: "w-run-kinds", name: "Run Kinds Surface", description: "fixture", systemPrompt: marker("surface"), toolNames: [] },
    ],
  });
  await run.done;
  const failed = run.events.find((e) => e.type === "run_finished" && e.reason !== "completed");
  if (failed) throw new Error(`the chat run did not complete: ${JSON.stringify(failed)}`);

  const headlessResult = await runSubAgent(headless, "go", { conversationId });
  if (headlessResult.error) throw new Error(`the headless run failed: ${headlessResult.error}`);

  const systemPrompt = {} as Record<RunKindProbe, string>;
  for (const kind of RUN_KINDS) {
    const first = stub.requests.find((r) => kindOf(r) === kind && !answersAToolResult(r));
    if (!first) throw new Error(`no model request was made for the ${kind} run`);
    systemPrompt[kind] = systemOf(first);
  }
  return { systemPrompt, stub };
}
