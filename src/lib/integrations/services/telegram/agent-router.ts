import "server-only";
import { getAgent } from "@/lib/agent/subagents/store";
import { runSubAgent } from "@/lib/agent/subagents/runner";
import { logger } from "@/lib/logging";
import { mutateState, readState } from "../../state/store";
import { IntegrationConfigError } from "../../errors";
import type { Agent } from "@/lib/agent/subagents/types";
import { readBotToken } from "./auth";
import { telegramFetch } from "./client";
import type { TelegramMessage, TelegramUpdate } from "./adapters/bot";
import { appendMessage, readContext, type ContextMessage } from "./context-cache";
import { isTelegramChatId, MAX_REFUSED_SENDERS, senderPermitted, type RefusedSender } from "./allowlist";

// Auto-reply router for the Telegram bot.
//
// When agent-routing is enabled in state.services.bot.config.agentConfig, every
// incoming text message (from long-poll or webhook — same code path) FROM A
// SENDER THE USER LISTED (allowlist.ts) is:
//   1. Appended to the chat's rolling context (context-cache).
//   2. Handed to the configured sub-agent with the last N turns prepended.
//   3. The agent's textual response is sent back to the chat via sendMessage
//      and also appended to the context (as an `assistant` turn).
//
// Failures never propagate out of routeUpdate — a broken agent must not break
// the poller. If the config declares a `fallbackMessage`, it's sent verbatim
// on any error; otherwise the failure is logged and no reply is sent.
//
// Two refusals come before any of that, because a bot is public — anyone who
// finds its @username can message it:
//   - a sender not on the allow-list is not routed and gets no reply (not even
//     the fallback); its id, never its text, is kept for Settings;
//   - a `type: claude` agent is never run from Telegram. It is Claude Code
//     working on BOS's own source, and a chat message is not a development
//     request anyone reviewed.

const LOG_COMPONENT = "integrations.telegram.agent-router";

/** The model seam. A routed message runs a real agent — a billable model call,
 *  or for a `claude` agent a Claude Code process — so a test replaces this, never
 *  the network guard. Same `_…ForTests` convention as `_setAgentLayerForTests`
 *  in self-heal. */
export interface AgentRouterLayer {
  runSubAgent: typeof runSubAgent;
}
const DEFAULT_LAYER: AgentRouterLayer = { runSubAgent };
let layer: AgentRouterLayer = DEFAULT_LAYER;
export function _setAgentRouterLayerForTests(override: Partial<AgentRouterLayer> | null): void {
  layer = override ? { ...DEFAULT_LAYER, ...override } : DEFAULT_LAYER;
}

/**
 * Shape stored in state.services.bot.config.agentConfig. All fields are
 * optional to keep the schema forward-compatible; the router treats missing
 * fields as "disabled".
 */
export interface TelegramAgentConfig {
  enabled?: boolean;
  agentId?: string;
  /** "auto_reply" (default) posts a reply automatically. "manual" is a no-op —
   *  reserved for future flows where a human approves the draft in an inbox. */
  mode?: "auto_reply" | "manual";
  /** Turns of prior context injected into the prompt. Defaults to 10. */
  contextDepth?: number;
  /** Sent verbatim on router error when non-empty. */
  fallbackMessage?: string;
  /** Telegram user ids whose messages are routed. Empty or absent: nobody's. */
  allowedUserIds?: string[];
  /** Chat ids in which every message is routed, whoever sent it. */
  allowedChatIds?: string[];
}

/** Why `agent` may not answer from Telegram, or undefined when it may. */
function refuseFromTelegram(agent: Agent): string | undefined {
  if (agent.type !== "claude") return undefined;
  return `Agent "${agent.id}" is a Claude Code agent (it edits BOS's source) and is never run from Telegram — pick a local agent for the bot.`;
}

/** Keep a refused sender for Settings — newest first, one entry per sender,
 *  at most MAX_REFUSED_SENDERS. The message text is never stored. */
async function recordRefusedSender(message: TelegramMessage): Promise<void> {
  const entry: RefusedSender = {
    ...(message.from ? { userId: String(message.from.id) } : {}),
    chatId: String(message.chat.id),
    ...(message.from?.username ? { username: message.from.username } : message.chat.username ? { username: message.chat.username } : {}),
    ...(message.from?.first_name ? { name: message.from.first_name } : message.chat.title ? { name: message.chat.title } : {}),
    at: Date.now(),
  };
  const key = (r: RefusedSender) => r.userId ?? `chat:${r.chatId}`;
  await mutateState("telegram", (prev) => {
    const existing = prev.services["bot"] ?? { enabled: true, config: {} };
    const config = existing.config ?? {};
    const previous = Array.isArray(config.refusedSenders) ? (config.refusedSenders as RefusedSender[]) : [];
    const refusedSenders = [entry, ...previous.filter((r) => key(r) !== key(entry))].slice(0, MAX_REFUSED_SENDERS);
    return { ...prev, services: { ...prev.services, bot: { ...existing, config: { ...config, refusedSenders } } } };
  });
}

/** Namespace key for context files — falls back to "default" if the bot isn't
 *  connected. In practice the poller/webhook only run after connect, so the
 *  fallback is defensive. */
function contextNamespace(botInfo: unknown): string {
  const info = botInfo as { id?: number } | undefined;
  return info?.id ? String(info.id) : "default";
}

export interface AgentRouteResult {
  handled: boolean;
  /** The sender is not on the allow-list — nothing ran, nothing was sent. */
  refused?: boolean;
  replyText?: string;
  error?: string;
}

/**
 * Route one raw Telegram Update through the configured sub-agent. Safe to
 * fire-and-forget: never throws.
 */
export async function routeUpdate(update: TelegramUpdate): Promise<AgentRouteResult> {
  try {
    const message = update.message ?? update.channel_post;
    const text = message?.text ?? message?.caption;
    if (!message || !text || !text.trim()) return { handled: false };
    // Ignore edits and callback queries — the router only auto-replies to
    // fresh inbound text. Edits are surfaced as separate event types and would
    // otherwise cause double replies.
    if (update.edited_message || update.edited_channel_post || update.callback_query) {
      return { handled: false };
    }

    const state = await readState("telegram");
    const botConfig = state.services["bot"]?.config ?? {};
    const cfg = (botConfig.agentConfig as TelegramAgentConfig | undefined) ?? {};
    if (!cfg.enabled) return { handled: false };
    if ((cfg.mode ?? "auto_reply") !== "auto_reply") return { handled: false };

    const agentId = (cfg.agentId ?? "").trim();
    if (!agentId) return { handled: false };
    // Telegram always sends an integer; anything else names a file in the
    // context store (context-cache.ts refuses it too) and is not routed.
    if (!isTelegramChatId(String(message.chat.id))) {
      logger().warn(LOG_COMPONENT, "update not routed: its chat id is not a Telegram chat id", { updateId: update.update_id });
      return { handled: false };
    }
    if (!senderPermitted(cfg, { fromId: message.from?.id, chatId: message.chat.id })) {
      logger().info(LOG_COMPONENT, "message not routed: the sender is not on the auto-reply allow-list (Settings → Integrations → Telegram → Agent auto-reply)", {
        userId: message.from?.id,
        chatId: message.chat.id,
        username: message.from?.username,
      });
      await recordRefusedSender(message);
      return { handled: false, refused: true };
    }
    const agent = await getAgent(agentId);
    if (!agent) {
      const err = `Configured agent "${agentId}" not found`;
      logger().warn(LOG_COMPONENT, err);
      await sendFallback(message.chat.id, cfg.fallbackMessage);
      return { handled: true, error: err };
    }
    const refusal = refuseFromTelegram(agent);
    if (refusal) {
      logger().warn(LOG_COMPONENT, refusal, { agentId, chatId: message.chat.id });
      await sendFallback(message.chat.id, cfg.fallbackMessage);
      return { handled: true, error: refusal };
    }

    const botId = contextNamespace(botConfig.botInfo);
    const chatId = String(message.chat.id);
    const depth = clampDepth(cfg.contextDepth);
    const history = await readContext(botId, chatId, depth);

    const userTurn: ContextMessage = {
      role: "user",
      content: text,
      timestamp: (message.date ?? Math.floor(Date.now() / 1000)) * 1000,
    };
    await appendMessage(botId, chatId, userTurn);

    const task = buildTask(history, userTurn);
    const run = await layer.runSubAgent(agent, task, { contentOnly: true });
    if (run.error) {
      logger().error(LOG_COMPONENT, "agent run failed", run.error, { agentId, chatId });
      await sendFallback(message.chat.id, cfg.fallbackMessage);
      return { handled: true, error: run.error };
    }
    const replyText = (run.output ?? "").trim();
    if (!replyText) {
      // Agent chose to stay silent — record nothing, send nothing.
      return { handled: true };
    }

    await sendReply(message.chat.id, replyText);
    await appendMessage(botId, chatId, {
      role: "assistant",
      content: replyText,
      timestamp: Date.now(),
    });
    return { handled: true, replyText };
  } catch (err) {
    const message = (err as Error).message ?? "unknown error";
    logger().error(LOG_COMPONENT, "routeUpdate crashed", err);
    return { handled: false, error: message };
  }
}

/**
 * Programmatic entry point used by the `agent_route_message` adapter action —
 * lets a caller (LLM, script, test) drive the router without an actual
 * Telegram Update. `replyChatId` is where the response is sent, and defaults
 * to the same chat that produced the incoming text.
 */
export async function routeManualMessage(input: {
  chatId: string | number;
  text: string;
  agentId?: string;
  contextDepth?: number;
}): Promise<AgentRouteResult> {
  // The caller names the chat, and the chat id names a file (context-cache.ts):
  // refuse anything that is not a Telegram chat id before an agent runs.
  if (!isTelegramChatId(String(input.chatId))) {
    throw new IntegrationConfigError(
      `"${String(input.chatId)}" is not a Telegram chat id — use the chat's numeric id or its @username`,
      { integrationId: "telegram" },
    );
  }
  const state = await readState("telegram");
  const botConfig = state.services["bot"]?.config ?? {};
  const cfg = (botConfig.agentConfig as TelegramAgentConfig | undefined) ?? {};
  const agentId = (input.agentId ?? cfg.agentId ?? "").trim();
  if (!agentId) return { handled: false, error: "no agentId configured" };
  const agent = await getAgent(agentId);
  if (!agent) return { handled: false, error: `agent "${agentId}" not found` };
  const refusal = refuseFromTelegram(agent);
  if (refusal) throw new IntegrationConfigError(refusal, { integrationId: "telegram" });

  const botId = contextNamespace(botConfig.botInfo);
  const chatId = String(input.chatId);
  const depth = clampDepth(input.contextDepth ?? cfg.contextDepth);
  const history = await readContext(botId, chatId, depth);
  const userTurn: ContextMessage = {
    role: "user",
    content: input.text,
    timestamp: Date.now(),
  };
  await appendMessage(botId, chatId, userTurn);

  const task = buildTask(history, userTurn);
  const run = await layer.runSubAgent(agent, task, { contentOnly: true });
  if (run.error) return { handled: true, error: run.error };
  const replyText = (run.output ?? "").trim();
  if (!replyText) return { handled: true };
  await sendReply(input.chatId, replyText);
  await appendMessage(botId, chatId, {
    role: "assistant",
    content: replyText,
    timestamp: Date.now(),
  });
  return { handled: true, replyText };
}

function clampDepth(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 10;
  return Math.max(1, Math.min(50, Math.floor(v)));
}

function buildTask(history: ContextMessage[], next: ContextMessage): string {
  // Kept intentionally minimal — the sub-agent's own systemPrompt owns the
  // persona; this prefix only sets the channel + response contract.
  const preamble =
    "You are replying as a Telegram bot in an ongoing chat. Format your response using standard Telegram MarkdownV2 syntax: *bold*, _italic_, `inline code`, ~strikethrough~, [links](https://example.com). Write reserved characters like - . ! ( ) plainly — the system escapes them for you.\n" +
    "Reply with ONLY the message text (no XML tags, no role labels, no commentary).\n" +
    "Keep replies concise and appropriate for a chat window.";
  const transcript = history
    .map((m) => `<${m.role}>${m.content}</${m.role}>`)
    .join("\n");
  const priorSection = transcript ? `\n\nPrior conversation:\n${transcript}` : "";
  return `${preamble}${priorSection}\n\nNew user message:\n${next.content}\n\nYour reply:`;
}

/**
 * Escape every MarkdownV2 special character with a preceding backslash.
 * Building block for sanitizeMarkdownV2 — applied to text outside formatting
 * spans and to the inner text of emphasis/link labels (Telegram requires
 * escaping inside entities too).
 *
 * Covers the backslash itself (a raw '\' would otherwise consume the next
 * character) and Telegram's full reserved set including '{' and '}', plus
 * '/' (harmless to escape — MarkdownV2 allows escaping any ASCII char).
 */
export function escapeMarkdownV2(text: string): string {
  return text.replace(/[\\*_[\]()~>`#+\-.!|/={}]/g, "\\$&");
}

/**
 * Make agent output safe for parse_mode "MarkdownV2" without destroying its
 * formatting. Well-formed spans — `code`, [label](url), *bold*, _italic_,
 * ~strikethrough~ — are stashed behind \x00<n>\x00 placeholders (with their
 * inner text escaped per Telegram's entity rules), every remaining reserved
 * character is backslash-escaped, then the spans are restored. Malformed
 * markdown (an unpaired '*', a link missing its ')') matches no span and is
 * escaped down to literal text, so Telegram can never reject the message with
 * "can't parse entities".
 *
 * Deliberately non-nesting for emphasis (bold inside italic is escaped, not
 * rendered) and single-line: a marker pair spanning a newline is treated as
 * two stray characters, matching how people actually type chat messages.
 */
export function sanitizeMarkdownV2(text: string): string {
  const spans: string[] = [];
  const stash = (rendered: string): string => {
    spans.push(rendered);
    return `\x00${spans.length - 1}\x00`;
  };

  // \x00 can't occur in legitimate agent output; strip it so crafted text
  // can't alias a placeholder.
  let out = text.replace(/\x00/g, "");

  // Inline code first: its content is literal to Telegram, so it must be
  // hidden before emphasis/link matching and kept verbatim except for the two
  // characters MarkdownV2 reserves inside code entities: '\' and '`'.
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash("`" + code.replace(/[\\`]/g, "\\$&") + "`"));

  // Links: escape the label like normal text; in the URL only '\' and ')'
  // are reserved (and ')' can't appear here — the match stops at the first).
  out = out.replace(/\[([^\][\n]+)\]\(([^()\n]+)\)/g, (_m, label: string, url: string) =>
    stash("[" + escapeMarkdownV2(label) + "](" + url.replace(/\\/g, "\\\\") + ")"));

  // Paired single-line emphasis. Inner text is escaped (Telegram requires
  // escaping inside entities); earlier placeholders inside it survive because
  // \x00 and digits aren't reserved characters.
  for (const [marker, re] of [
    ["*", /\*([^*\n]+)\*/g],
    ["_", /_([^_\n]+)_/g],
    ["~", /~([^~\n]+)~/g],
  ] as const) {
    out = out.replace(re, (_m, inner: string) =>
      stash(marker + escapeMarkdownV2(inner) + marker));
  }

  out = escapeMarkdownV2(out);

  // Restore iteratively — a span stashed early (code inside bold) sits inside
  // a span stashed later, so one pass isn't enough.
  while (/\x00\d+\x00/.test(out)) {
    out = out.replace(/\x00(\d+)\x00/g, (_m, i: string) => spans[Number(i)]);
  }
  return out;
}

export async function sendReply(chatId: string | number, text: string): Promise<void> {
  const token = await readBotToken();
  if (!token) throw new Error("bot token missing (integration disconnected)");
  // MarkdownV2 parse mode with server-side sanitization: the agent writes
  // standard MarkdownV2 formatting and leaves reserved characters raw (see
  // buildTask); sanitizeMarkdownV2 escapes everything outside well-formed
  // formatting spans so Telegram never rejects a reply over stray punctuation.
  await telegramFetch(token, "sendMessage", {
    chat_id: chatId,
    text: sanitizeMarkdownV2(text),
    parse_mode: "MarkdownV2",
    disable_web_page_preview: true,
  });
}

async function sendFallback(chatId: string | number, fallback: string | undefined): Promise<void> {
  const text = (fallback ?? "").trim();
  if (!text) return;
  try {
    await sendReply(chatId, text);
  } catch (err) {
    logger().warn(LOG_COMPONENT, "fallback send failed", { chatId, error: (err as Error).message });
  }
}
