// Reproduction: a chat id named any file under data/ — and overwrote it.
//
// The auto-reply context store (src/lib/integrations/services/telegram/
// context-cache.ts) joined the chat id into a path unchecked:
//
//   function chatFile(botId: string, chatId: string): string {
//     return path.join(botDir(botId), `${chatId}.json`);
//   }
//
// and `agent_route_message` hands it the CALLER's chatId (bot.ts → routeMessage
// → agent-router.ts routeManualMessage → appendMessage). So
//
//   agent_route_message {"chatId":"../../../../system/credentials-index", …}
//
// wrote a chat-context JSON over data/system/credentials-index.json — the file
// the Bastion routes every webhook delivery by. The same join served a chat id
// arriving in an Update.
//
// Expected behaviour: a chat id is what the Bot API accepts — an integer or an
// @username — and anything else is refused before the agent runs or a byte is
// written; the store also refuses any path that would leave its own directory.
//
// The model seam is `_setAgentRouterLayerForTests`.
//
// Run: npm run test:unit -- tests/integrations/telegram-chat-context-jail.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import type { Agent, AgentRunResult } from "../../src/lib/agent/subagents/types";
import { _setAgentRouterLayerForTests } from "../../src/lib/integrations/services/telegram/agent-router";
import { enableWebhook } from "../../src/lib/integrations/webhooks/manager";
import { readWebhookSecrets } from "../../src/lib/integrations/webhooks/store";
import {
  BOT_ID,
  connectTestBot,
  deliverWebhook,
  invokeBot,
  openTelegramSandbox,
  saveAgentConfig,
  stubTelegramApi,
  type TelegramStub,
} from "./_telegram-fixture";

const OWNER = 4242;
const TRAVERSAL = "../../../../system/credentials-index";
const INDEX_BEFORE = JSON.stringify({ version: 1, entries: { abc: { service: "telegram-webhook" } } });

interface Rig {
  dir: string;
  api: TelegramStub;
  runs: Array<{ agent: Agent; task: string }>;
  helper: Agent;
  indexFile: string;
  dispose: () => Promise<void>;
}

async function rig(label: string): Promise<Rig> {
  const { dir, dispose } = openTelegramSandbox(label);
  const api = stubTelegramApi();
  const runs: Array<{ agent: Agent; task: string }> = [];
  _setAgentRouterLayerForTests({
    runSubAgent: async (agent, task): Promise<AgentRunResult> => {
      runs.push({ agent, task });
      return { agent: agent.name, type: agent.type, task, output: "ok", steps: 1, toolCalls: [], runId: "run-1", endedReason: "completed" };
    },
  });
  await connectTestBot();
  const helper = await createSubAgent({ name: "Context Helper", description: "answers chats", systemPrompt: "Be brief.", tools: [] });
  await saveAgentConfig({ enabled: true, agentId: helper.id, allowedUserIds: [String(OWNER)] });
  const indexFile = path.join(dir, "system", "credentials-index.json");
  await fs.mkdir(path.dirname(indexFile), { recursive: true });
  await fs.writeFile(indexFile, INDEX_BEFORE);
  return {
    dir,
    api,
    runs,
    helper,
    indexFile,
    dispose: async () => {
      _setAgentRouterLayerForTests(null);
      api.restore();
      await dispose();
    },
  };
}

test.describe("the chat-context store stays in its own directory", () => {
  test("agent_route_message with a traversing chat id is refused, runs nothing and writes nothing", async () => {
    const r = await rig("tg-ctx-traversal-invoke");
    try {
      const { status, body } = await invokeBot("agent_route_message", { chatId: TRAVERSAL, text: "hi" });
      expect(await fs.readFile(r.indexFile, "utf8")).toBe(INDEX_BEFORE);
      expect(status).toBe(400);
      expect(body.error?.message).toMatch(/chat id/i);
      expect(r.runs).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("an Update whose chat id traverses writes nothing outside the store", async () => {
    const r = await rig("tg-ctx-traversal-webhook");
    try {
      await enableWebhook({ integrationId: "telegram", serviceId: "bot", origin: "https://bos.example.com" });
      const secret = (await readWebhookSecrets("telegram", "bot"))!.primary;
      const update = {
        update_id: 900,
        message: { message_id: 1, date: 1758240000, chat: { id: TRAVERSAL, type: "private" }, from: { id: OWNER, is_bot: false, first_name: "Owner" }, text: "hi" },
      };
      // Enabling legitimately records the webhook's secret in the index.
      const indexBefore = await fs.readFile(r.indexFile, "utf8");
      await deliverWebhook("telegram", "bot", JSON.stringify(update), { "x-telegram-bot-api-secret-token": secret });
      expect(await fs.readFile(r.indexFile, "utf8")).toBe(indexBefore);
      expect(r.runs).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("numeric and @username chat ids are kept under context/<bot id>/", async () => {
    const r = await rig("tg-ctx-valid");
    try {
      for (const chatId of ["-1001234567890", "@ops_team"]) {
        const { status } = await invokeBot("agent_route_message", { chatId, text: "hello" });
        expect(status, chatId).toBe(200);
        const file = path.join(r.dir, "integrations", "telegram", "context", String(BOT_ID), `${chatId}.json`);
        const saved = JSON.parse(await fs.readFile(file, "utf8")) as { messages: Array<{ role: string }> };
        expect(saved.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      }
      expect(r.runs).toHaveLength(2);
    } finally {
      await r.dispose();
    }
  });
});
