import type { ChatMessage } from "./messages";

// Message alternatives — the kept versions of a reply (spec 064, design §2).
//
// Framework-free on purpose (no `server-only`, no React): the conversation
// store reconciles and indexes with it on the server, and the Assistant draws
// `‹ n / m ›` from `viewOf` in the browser. One model, two callers.
//
// THE SHAPE. A conversation file keeps `messages` exactly as before — the
// ACTIVE reply of every turn — and the inactive ones beside it under one
// top-level key, `alternatives`, which every older writer carries through
// untouched (design §8). There is no "active" pointer: the active version of a
// turn IS whatever the transcript holds (ADR-3), so an older BOS rewriting the
// transcript cannot make the two disagree — `reconcile` puts them back in line.
//
//   { "v": 1, "turns": { "<user message id>": {
//       "order": ["<reply id>", …],                 // every version, display order
//       "inactive": { "<reply id>": ChatMessage[] } } } }
//
// A TURN is a user message and its REPLY: every message after it up to the
// next user message. A reply's id is its first message's id. A reply is a
// VERSION when it is non-empty and does not end in an error card (C-4).

/** The stored version this code writes and understands. */
export const ALTERNATIVES_VERSION = 1;

export interface StoredTurn {
  /** Every version of the turn in display order, the active one included. */
  order: string[];
  /** The inactive versions' messages, by reply id — persisted exactly as `messages` are. */
  inactive: Record<string, ChatMessage[]>;
}

export interface StoredAlternatives {
  v: typeof ALTERNATIVES_VERSION;
  turns: Record<string, StoredTurn>;
}

/** What clients and items get: the stored shape with every body replaced by
 *  its message ids. Never carries an inactive version's text (FR-004). */
export interface AlternativesIndex {
  turns: Record<string, { order: string[]; inactive: Record<string, string[]> }>;
}

/** One turn's versions as a viewer sees them. */
export interface TurnVersions {
  turnId: string;
  versions: { id: string; messageIds: string[] }[];
  /** Which version the transcript holds; null when its reply is not a version
   *  (an error card, or nothing at all). */
  activeIndex: number | null;
  /** Only the last turn, and not while a run is writing it (C-1, FR-006). */
  switchable: boolean;
}

export const EMPTY_INDEX: AlternativesIndex = { turns: {} };

/** The reply of `turnId`: `[start, end)` in `messages`, or undefined when
 *  `turnId` is not a user message there. */
export function replyRange(messages: ChatMessage[], turnId: string): { start: number; end: number } | undefined {
  const at = messages.findIndex((m) => m.id === turnId);
  if (at === -1 || messages[at].role !== "user") return undefined;
  let end = at + 1;
  while (end < messages.length && messages[end].role !== "user") end++;
  return { start: at + 1, end };
}

/** Is this reply a version — something worth keeping (C-4)? */
export function isVersion(reply: ChatMessage[]): boolean {
  return reply.length > 0 && !reply[reply.length - 1].error;
}

/** The id of the transcript's reply to `turnId` when it is a version, else null. */
function versionIdIn(messages: ChatMessage[], range: { start: number; end: number }): string | null {
  const reply = messages.slice(range.start, range.end);
  return isVersion(reply) ? reply[0].id : null;
}

/** A record this code wrote: version 1. Anything else is left byte-for-byte
 *  alone by every writer and read as "no alternatives" — the rule this feature
 *  asks of older code, applied to newer (design §2). */
export function isCurrentRecord(stored: unknown): stored is StoredAlternatives {
  return !!stored && typeof stored === "object" && (stored as { v?: unknown }).v === ALTERNATIVES_VERSION;
}

/** Every kept, inactive version's messages — each a reply of its own. A record
 *  of a version this code does not know (a newer BOS) holds nothing it can read. */
export function keptVersionsOf(stored: unknown): ChatMessage[][] {
  if (!isCurrentRecord(stored)) return [];
  return Object.values(stored.turns).flatMap((turn) => Object.values(turn.inactive));
}

/** A version-1 record whose shape is not one. A damaged state file is an
 *  error, never "nothing saved" (design-heuristics): reading this as "no
 *  alternatives" would let the next write drop every kept version. */
export class AlternativesDamagedError extends Error {
  constructor(what: string) {
    super(`the conversation's alternatives are damaged: ${what}`);
    this.name = "AlternativesDamagedError";
  }
}

function checkedTurns(stored: StoredAlternatives): Record<string, StoredTurn> {
  const turns = stored.turns;
  if (!turns || typeof turns !== "object" || Array.isArray(turns)) throw new AlternativesDamagedError("`turns` is not an object");
  for (const [turnId, entry] of Object.entries(turns)) {
    if (!entry || !Array.isArray(entry.order) || !entry.inactive || typeof entry.inactive !== "object") {
      throw new AlternativesDamagedError(`turn ${JSON.stringify(turnId)} has no order or inactive versions`);
    }
    for (const [id, body] of Object.entries(entry.inactive)) {
      if (!Array.isArray(body) || body.length === 0) throw new AlternativesDamagedError(`version ${JSON.stringify(id)} has no messages`);
    }
  }
  return turns;
}

/** Bring stored alternatives in line with the transcript (design §2, rules
 *  1–4). Returns undefined when nothing is left to store — a conversation that
 *  never regenerated has no `alternatives` key at all. A record of an unknown
 *  version is returned as it is. Never mutates its input. */
export function reconcile(messages: ChatMessage[], stored: unknown): unknown {
  if (stored === undefined || stored === null) return undefined;
  if (!isCurrentRecord(stored)) return stored;
  const turns: Record<string, StoredTurn> = {};
  for (const [turnId, entry] of Object.entries(checkedTurns(stored))) {
    // 1. Its turn is gone: an edit, a Delete last turn or a cut removed it.
    const range = replyRange(messages, turnId);
    if (!range) continue;
    const current = versionIdIn(messages, range);
    // 4a. The transcript wins over an inactive copy of its own reply.
    const inactive = Object.fromEntries(Object.entries(entry.inactive).filter(([id]) => id !== current));
    // 3. Only inactive ids and the transcript's version id; every inactive
    //    version is in the order (a version nothing lists could never be shown).
    const order = entry.order.filter((id, i, all) => (id in inactive || id === current) && all.indexOf(id) === i);
    for (const id of Object.keys(inactive)) if (!order.includes(id)) order.push(id);
    // 2. The transcript's reply, when it is a version.
    if (current && !order.includes(current)) order.push(current);
    // 4b. Nothing inactive: nothing to keep.
    if (Object.keys(inactive).length === 0) continue;
    turns[turnId] = { order, inactive };
  }
  return Object.keys(turns).length ? { v: ALTERNATIVES_VERSION, turns } : undefined;
}

/** The ids-only index of stored alternatives. */
export function indexOf(stored: unknown): AlternativesIndex {
  if (!isCurrentRecord(stored)) return EMPTY_INDEX;
  const turns: AlternativesIndex["turns"] = {};
  for (const [turnId, entry] of Object.entries(checkedTurns(stored))) {
    turns[turnId] = {
      order: [...entry.order],
      inactive: Object.fromEntries(Object.entries(entry.inactive).map(([id, body]) => [id, body.map((m) => m.id)])),
    };
  }
  return { turns };
}

/** The placeholder for a reply still being written (mockup 3). */
export const RUNNING_VERSION_ID = "(running)";

/** Every turn with versions, as a viewer draws it, keyed by turn id.
 *
 *  Applies `reconcile`'s rules to the client's own messages, because those
 *  move between two indexes: a regenerate's new reply lands after the
 *  `run_started` that carried the index. While `running`, the last turn's
 *  reply being written counts as its newest version (`n+1 / n+1`), even
 *  before its first message has landed. */
export function viewOf(
  messages: ChatMessage[],
  index: AlternativesIndex,
  opts: { running?: boolean } = {},
): Record<string, TurnVersions> {
  const lastTurn = [...messages].reverse().find((m) => m.role === "user")?.id;
  const out: Record<string, TurnVersions> = {};
  for (const [turnId, entry] of Object.entries(index.turns)) {
    const range = replyRange(messages, turnId);
    if (!range) continue;
    const reply = messages.slice(range.start, range.end);
    const current = isVersion(reply) ? reply[0].id : null;
    const ids = entry.order.filter((id) => id in entry.inactive || id === current);
    for (const id of Object.keys(entry.inactive)) if (!ids.includes(id)) ids.push(id);
    if (current && !ids.includes(current)) ids.push(current);
    const versions = ids.map((id) => ({
      id,
      messageIds: id === current ? reply.map((m) => m.id) : (entry.inactive[id] ?? []),
    }));
    const isLast = turnId === lastTurn;
    if (isLast && opts.running && !current) versions.push({ id: RUNNING_VERSION_ID, messageIds: reply.map((m) => m.id) });
    if (versions.length === 0) continue;
    const activeAt = isLast && opts.running && !current ? versions.length - 1 : current ? ids.indexOf(current) : -1;
    out[turnId] = {
      turnId,
      versions,
      activeIndex: activeAt === -1 ? null : activeAt,
      switchable: isLast && !opts.running,
    };
  }
  return out;
}

/** The version ‹ (`prev`) or › (`next`) brings in, or null when the arrow has
 *  nowhere to go. */
export function stepTarget(view: TurnVersions, dir: "prev" | "next"): string | null {
  if (!view.switchable || view.versions.length === 0) return null;
  // The current reply is not a version (an error card, or nothing): ‹ brings
  // the newest version back, › the first (C-8, design Q-2).
  if (view.activeIndex === null) return (dir === "prev" ? view.versions[view.versions.length - 1] : view.versions[0]).id;
  return view.versions[view.activeIndex + (dir === "prev" ? -1 : 1)]?.id ?? null;
}
