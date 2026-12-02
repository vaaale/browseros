// Shared fixture for the Telegram bot tests: a stand-in Bot API and a
// connected bot in a sandboxed data dir.
//
// The stand-in replaces `fetch` for https://api.telegram.org only and answers
// each Bot API method from a table, recording what BOS sent — the JSON body,
// or the FormData of a multipart upload. Any other host throws, so a test
// that strays (Google, a model provider) fails loudly instead of reaching the
// network guard. No request leaves the process.
import "../services/_stub-server-only";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { _resetDeliveryRing } from "../../src/lib/integrations/webhooks/verify";
import { connectBot } from "../../src/lib/integrations/services/telegram/auth";
import { PATCH as patchIntegration, GET as getIntegration } from "../../src/app/api/integrations/[id]/route";
import { POST as invokeRoute } from "../../src/app/api/integrations/[id]/services/[serviceId]/invoke/route";
import { POST as receiverRoute } from "../../src/app/api/integrations/webhooks/[integrationId]/[serviceId]/route";

export const BOT_TOKEN = "12345:TEST_TOKEN_abcdefghijklmnopqrst";
export const BOT_ID = 777000111;

export interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
  form?: FormData;
}

type Answer = unknown | ((call: TelegramCall) => unknown);

export interface TelegramStub {
  calls: TelegramCall[];
  /** Replace or add answers while the stub is installed. */
  answer: (method: string, payload: Answer) => void;
  restore: () => void;
}

/** Install the stand-in Bot API. `answers[method]` is the full response
 *  (`{ ok, result }`) or a function of the call returning one. */
export function stubTelegramApi(answers: Record<string, Answer> = {}): TelegramStub {
  const table: Record<string, Answer> = {
    getMe: { ok: true, result: { id: BOT_ID, is_bot: true, first_name: "BOS", username: "bos_test_bot" } },
    sendMessage: (c: TelegramCall) => ({ ok: true, result: { message_id: 1, date: 0, chat: { id: Number(c.body.chat_id) || 0, type: "private" } } }),
    sendDocument: { ok: true, result: { message_id: 2, date: 0, chat: { id: 1, type: "private" } } },
    sendPhoto: { ok: true, result: { message_id: 3, date: 0, chat: { id: 1, type: "private" } } },
    setWebhook: { ok: true, result: true },
    deleteWebhook: { ok: true, result: true },
    getUpdates: { ok: true, result: [] },
    ...answers,
  };
  const calls: TelegramCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.telegram.org") throw new Error(`unexpected request to ${url.hostname}`);
    const method = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    const call: TelegramCall =
      init?.body instanceof FormData
        ? { method, body: {}, form: init.body }
        : { method, body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {} };
    calls.push(call);
    const answer = table[method];
    if (answer === undefined) throw new Error(`unexpected Telegram method: ${method}`);
    const payload = typeof answer === "function" ? (answer as (c: TelegramCall) => unknown)(call) : answer;
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return {
    calls,
    answer: (method, payload) => {
      table[method] = payload;
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** A sandboxed data dir, plus the process-global state these tests touch. */
export function openTelegramSandbox(label: string): { dir: string; dispose: () => Promise<void> } {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- useTestDataDir is a test helper (temp-dir setup), not a React hook
  const { dir, cleanup } = useTestDataDir(label);
  _resetKeyCache();
  _resetDeliveryRing();
  return {
    dir,
    dispose: async () => {
      _resetKeyCache();
      _resetDeliveryRing();
      await cleanup();
    },
  };
}

/** Connect the bot the way the connect route does (getMe → token → state). */
export async function connectTestBot(): Promise<void> {
  await connectBot(BOT_TOKEN);
}

/** Save the bot's agent auto-reply settings through the route Settings uses. */
export async function saveAgentConfig(agentConfig: Record<string, unknown>): Promise<void> {
  const req = new NextRequest("http://bos.test/api/integrations/telegram", {
    method: "PATCH",
    body: JSON.stringify({ services: { bot: { config: { agentConfig } } } }),
    headers: { "Content-Type": "application/json" },
  });
  const res = await patchIntegration(req, { params: Promise.resolve({ id: "telegram" }) });
  if (res.status !== 200) throw new Error(`PATCH /api/integrations/telegram → ${res.status}`);
}

/** What Settings reads: GET /api/integrations/telegram. */
export async function readIntegrationDetail(): Promise<{ state: { services: Record<string, { config?: Record<string, unknown> }> } }> {
  const res = await getIntegration(new NextRequest("http://bos.test/api/integrations/telegram"), {
    params: Promise.resolve({ id: "telegram" }),
  });
  return (await res.json()) as { state: { services: Record<string, { config?: Record<string, unknown> }> } };
}

/** POST /api/integrations/telegram/services/bot/invoke — the route items call. */
export async function invokeBot(method: string, args: Record<string, unknown>): Promise<{ status: number; body: { result?: unknown; error?: { code?: string; message?: string } } }> {
  const req = new NextRequest("http://bos.test/api/integrations/telegram/services/bot/invoke", {
    method: "POST",
    body: JSON.stringify({ method, args }),
    headers: { "Content-Type": "application/json" },
  });
  const res = await invokeRoute(req, { params: Promise.resolve({ id: "telegram", serviceId: "bot" }) });
  return { status: res.status, body: (await res.json()) as { result?: unknown; error?: { code?: string; message?: string } } };
}

/** A delivery to the framework's webhook receiver, as Telegram makes it. */
export async function deliverWebhook(
  integrationId: string,
  serviceId: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  const req = new NextRequest(`http://bos.test/api/integrations/webhooks/${integrationId}/${serviceId}`, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", ...headers },
  });
  return receiverRoute(req, { params: Promise.resolve({ integrationId, serviceId }) });
}

/** A Telegram Update carrying a new text message. */
export function textUpdate(input: {
  updateId: number;
  fromId?: number;
  chatId: number;
  chatType?: string;
  text: string;
  username?: string;
  channelPost?: boolean;
}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    message_id: input.updateId,
    date: 1758240000,
    chat: { id: input.chatId, type: input.chatType ?? "private" },
    text: input.text,
  };
  if (input.fromId !== undefined) {
    message.from = { id: input.fromId, is_bot: false, first_name: "Tester", ...(input.username ? { username: input.username } : {}) };
  }
  return input.channelPost ? { update_id: input.updateId, channel_post: message } : { update_id: input.updateId, message };
}
