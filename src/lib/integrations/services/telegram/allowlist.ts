// Who may drive the bot's agent, and what a Telegram id looks like —
// framework-free, so Settings and the router read the same rules.
//
// A Telegram bot is public: anyone who finds its @username can message it. So
// auto-reply answers only the senders the user NAMED — Telegram user ids, and
// chat ids whose every member the user vouches for. An absent or empty list
// permits nobody (072: an allow-list names what it permits; nothing named is
// nothing permitted). Ids are the numeric ones Telegram puts in every Update:
// a @username can be renamed and later claimed by someone else, a number
// cannot.

/** A numeric Telegram id: a user (positive) or a group/channel (negative). */
const NUMERIC_ID = /^-?[1-9]\d{0,19}$/;
/** A public @username, as the Bot API accepts it in place of a chat id. */
const USERNAME = /^@[A-Za-z0-9_]{1,32}$/;

/** Whether `value` is a chat id the Bot API takes: an integer or an @username.
 *  The one check a caller-supplied chat id passes before BOS stores anything
 *  under it (it names a file — see context-cache.ts). */
export function isTelegramChatId(value: string): boolean {
  return NUMERIC_ID.test(value) || USERNAME.test(value);
}

/** The numeric ids in a stored allow-list. Anything else in the list — a
 *  @username, a typo, a non-string — permits nothing. */
export function idList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const id = typeof entry === "number" && Number.isSafeInteger(entry) ? String(entry) : entry;
    if (typeof id === "string" && NUMERIC_ID.test(id.trim()) && !out.includes(id.trim())) out.push(id.trim());
  }
  return out;
}

/** Parse what the user typed into Settings (ids separated by commas, spaces or
 *  new lines). `invalid` names what was not a numeric id, so the form can say
 *  so instead of silently dropping it. */
export function parseIdListText(text: string): { ids: string[]; invalid: string[] } {
  const ids: string[] = [];
  const invalid: string[] = [];
  for (const token of text.split(/[\s,]+/)) {
    if (!token) continue;
    if (NUMERIC_ID.test(token)) {
      if (!ids.includes(token)) ids.push(token);
    } else {
      invalid.push(token);
    }
  }
  return { ids, invalid };
}

export interface AutoReplyPermits {
  allowedUserIds?: unknown;
  allowedChatIds?: unknown;
}

/** Whether a message may reach the agent: its sender is a listed user, or it
 *  was posted in a listed chat. A channel post has no sender, so only its chat
 *  can admit it. */
export function senderPermitted(cfg: AutoReplyPermits, message: { fromId?: number | string; chatId: number | string }): boolean {
  if (message.fromId !== undefined && idList(cfg.allowedUserIds).includes(String(message.fromId))) return true;
  return idList(cfg.allowedChatIds).includes(String(message.chatId));
}

/** A sender auto-reply refused, kept (without the message) so Settings can
 *  show the user the id to add. Stored at `services.bot.config.refusedSenders`,
 *  newest first. */
export interface RefusedSender {
  /** Absent for a channel post, which has no sender. */
  userId?: string;
  chatId: string;
  username?: string;
  name?: string;
  /** Epoch ms of the latest refused message. */
  at: number;
}

export const MAX_REFUSED_SENDERS = 10;
