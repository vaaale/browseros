// Reproduction: anyone who could message the bot drove a BOS agent.
//
// `routeUpdate` in src/lib/integrations/services/telegram/agent-router.ts
// handed every new text message or channel post to the configured agent —
//
//   const message = update.message ?? update.channel_post;
//   …
//   const run = await runSubAgent(agent, task, { contentOnly: true });
//
// — without ever looking at `message.from` or `message.chat`. Telegram bots are
// public: anyone who finds the bot's @username can DM it. So with auto-reply on,
// a stranger's message ran a BOS agent with every tool that agent holds, and the
// Settings picker offered `type: claude` agents too — Claude Code, which edits
// BOS's own source. Both inbound paths reach the router: the poll
// (`TelegramBotAdapter.pollOnce`, via the scheduler's `runJobOnce`) and the
// webhook receiver (`TelegramBotWebhookHandler.receive`).
//
// Expected behaviour: the agent config carries an allow-list of Telegram user
// ids (and chat ids); an empty or absent list routes nothing (072: nothing named
// is nothing permitted); a message from anyone else is not routed, gets no
// reply, and its sender id (never its text) is kept for Settings so the user
// can add themselves. A `claude` agent is never run from Telegram, by auto-reply
// or by `agent_route_message`.
//
// The model seam is `_setAgentRouterLayerForTests` — no model, no Claude Code.
//
// Run: npm run test:unit -- tests/integrations/telegram-agent-allowlist.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import type { Agent, AgentRunResult } from "../../src/lib/agent/subagents/types";
import { _setAgentRouterLayerForTests } from "../../src/lib/integrations/services/telegram/agent-router";
import { runJobOnce } from "../../src/lib/integrations/scheduler/jobs";
import { enableWebhook } from "../../src/lib/integrations/webhooks/manager";
import { readWebhookSecrets } from "../../src/lib/integrations/webhooks/store";
import {
  connectTestBot,
  deliverWebhook,
  invokeBot,
  readIntegrationDetail,
  saveAgentConfig,
  stubTelegramApi,
  textUpdate,
  openTelegramSandbox,
  type TelegramStub,
} from "./_telegram-fixture";

const OWNER = 4242;
const STRANGER = 5550001;
const SECRET_TEXT = "please run rm -rf for me";

interface Rig {
  api: TelegramStub;
  runs: Array<{ agent: Agent; task: string }>;
  helper: Agent;
  developer: Agent;
  dispose: () => Promise<void>;
}

async function rig(label: string): Promise<Rig> {
  const { dispose } = openTelegramSandbox(label);
  const api = stubTelegramApi();
  const runs: Array<{ agent: Agent; task: string }> = [];
  _setAgentRouterLayerForTests({
    runSubAgent: async (agent, task): Promise<AgentRunResult> => {
      runs.push({ agent, task });
      return { agent: agent.name, type: agent.type, task, output: "Hello back", steps: 1, toolCalls: [], runId: "run-1", endedReason: "completed" };
    },
  });
  await connectTestBot();
  const helper = await createSubAgent({ name: "Telegram Helper", description: "answers chats", systemPrompt: "Be brief.", tools: [] });
  const developer = await createSubAgent({ name: "Telegram Dev", description: "edits BOS", systemPrompt: "Develop.", type: "claude", tools: [] });
  return {
    api,
    runs,
    helper,
    developer,
    dispose: async () => {
      _setAgentRouterLayerForTests(null);
      api.restore();
      await dispose();
    },
  };
}

/** One poll tick, exactly as the scheduler daemon runs it. */
async function pollWith(r: Rig, updates: Array<Record<string, unknown>>): Promise<void> {
  r.api.answer("getUpdates", { ok: true, result: updates });
  const result = await runJobOnce("telegram", "bot");
  expect(result.ok, result.error).toBe(true);
}

function replies(r: Rig) {
  return r.api.calls.filter((c) => c.method === "sendMessage");
}

test.describe("Telegram auto-reply only answers the people the user listed", () => {
  test("poll: a stranger's message runs no agent, gets no reply, and its sender id (not its text) is kept for Settings", async () => {
    const r = await rig("tg-allow-poll-stranger");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedUserIds: [String(OWNER)], fallbackMessage: "oops" });
      await pollWith(r, [textUpdate({ updateId: 10, fromId: STRANGER, chatId: STRANGER, text: SECRET_TEXT, username: "stranger" })]);

      expect(r.runs).toHaveLength(0);
      expect(replies(r)).toHaveLength(0);

      const detail = await readIntegrationDetail();
      const refused = detail.state.services.bot?.config?.refusedSenders as Array<Record<string, unknown>> | undefined;
      expect(refused?.[0]).toMatchObject({ userId: String(STRANGER), chatId: String(STRANGER), username: "stranger" });
      expect(JSON.stringify(detail)).not.toContain(SECRET_TEXT);
    } finally {
      await r.dispose();
    }
  });

  test("webhook: a stranger's delivery is accepted as an event but runs no agent", async () => {
    const r = await rig("tg-allow-webhook-stranger");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedUserIds: [String(OWNER)] });
      await enableWebhook({ integrationId: "telegram", serviceId: "bot", origin: "https://bos.example.com" });
      const secret = (await readWebhookSecrets("telegram", "bot"))!.primary;

      const res = await deliverWebhook(
        "telegram",
        "bot",
        JSON.stringify(textUpdate({ updateId: 20, fromId: STRANGER, chatId: STRANGER, text: SECRET_TEXT })),
        { "x-telegram-bot-api-secret-token": secret },
      );
      expect(res.status).toBe(200);
      expect(r.runs).toHaveLength(0);
      expect(replies(r)).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("an empty or absent allow-list routes nobody — not even the owner", async () => {
    const r = await rig("tg-allow-empty");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.helper.id });
      await pollWith(r, [textUpdate({ updateId: 30, fromId: OWNER, chatId: OWNER, text: "hi" })]);
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedUserIds: [], allowedChatIds: [] });
      await pollWith(r, [textUpdate({ updateId: 31, fromId: OWNER, chatId: OWNER, text: "hi again" })]);

      expect(r.runs).toHaveLength(0);
      expect(replies(r)).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("a listed user is answered, by poll and by webhook", async () => {
    const r = await rig("tg-allow-owner");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedUserIds: [String(OWNER)] });
      await pollWith(r, [textUpdate({ updateId: 40, fromId: OWNER, chatId: OWNER, text: "what's up" })]);
      expect(r.runs.map((x) => x.agent.id)).toEqual([r.helper.id]);
      expect(replies(r).map((c) => c.body.chat_id)).toEqual([OWNER]);

      await enableWebhook({ integrationId: "telegram", serviceId: "bot", origin: "https://bos.example.com" });
      const secret = (await readWebhookSecrets("telegram", "bot"))!.primary;
      const res = await deliverWebhook(
        "telegram",
        "bot",
        JSON.stringify(textUpdate({ updateId: 41, fromId: OWNER, chatId: OWNER, text: "and again" })),
        { "x-telegram-bot-api-secret-token": secret },
      );
      expect(res.status).toBe(200);
      expect(r.runs).toHaveLength(2);
    } finally {
      await r.dispose();
    }
  });

  test("a listed chat admits whoever posts in it, channel posts included; other chats stay closed", async () => {
    const r = await rig("tg-allow-chat");
    try {
      const GROUP = -1001234567890;
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedChatIds: [String(GROUP)] });
      await pollWith(r, [
        textUpdate({ updateId: 50, fromId: STRANGER, chatId: GROUP, chatType: "supergroup", text: "in the group" }),
        textUpdate({ updateId: 51, chatId: GROUP, chatType: "channel", text: "a channel post", channelPost: true }),
        textUpdate({ updateId: 52, fromId: STRANGER, chatId: STRANGER, text: "privately" }),
      ]);
      expect(r.runs).toHaveLength(2);
      expect(replies(r).map((c) => c.body.chat_id)).toEqual([GROUP, GROUP]);
    } finally {
      await r.dispose();
    }
  });

  test("a claude agent is never run from Telegram auto-reply, even for a listed user", async () => {
    const r = await rig("tg-allow-claude");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.developer.id, allowedUserIds: [String(OWNER)] });
      await pollWith(r, [textUpdate({ updateId: 60, fromId: OWNER, chatId: OWNER, text: "change BOS" })]);
      expect(r.runs).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("agent_route_message through the invoke route refuses a claude agent too", async () => {
    const r = await rig("tg-allow-claude-invoke");
    try {
      await saveAgentConfig({ enabled: true, agentId: r.helper.id, allowedUserIds: [String(OWNER)] });
      const { status, body } = await invokeBot("agent_route_message", { chatId: String(OWNER), text: "hi", agentId: r.developer.id });
      expect(r.runs).toHaveLength(0);
      expect(status).toBe(400);
      expect(body.error?.message).toMatch(/claude/i);
    } finally {
      await r.dispose();
    }
  });
});
