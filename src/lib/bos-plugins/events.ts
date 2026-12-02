import "server-only";
import { randomUUID } from "crypto";

// An item's plugin events, for its own app (057 FR-020, design §3.10, ADR-9).
//
// One ring per item, in memory: sequence-numbered, at most 2,000 events or 1 MB
// of JSON, oldest dropped first — never persisted, never in BOS's event store
// (src/lib/events/), because this is private, high-rate traffic between an item
// and its own app (clarified). It lives on globalThis, so the plugin's emits
// (the loader's module graph) and the stream route (a route handler's) see one
// ring. It survives a plugin reload; uninstall drops it.
//
// `epoch` is a random id made with the ring: a subscriber whose cursor came from
// an earlier process (BOS restarted, the ring is new) is told so, instead of
// waiting for `seq` to catch up to a number it will never reach again.

export interface ItemEvent {
  seq: number;
  event: object;
}

export interface ItemEventsSince {
  epoch: string;
  /** The oldest seq still held (the next seq when the ring is empty). */
  oldest: number;
  /** The newest seq emitted (0 before the first). */
  latest: number;
  events: ItemEvent[];
  /** Events after `since` the ring no longer holds: how many, or null when the
   *  cursor is from another epoch (unknown). */
  gap?: { missed: number | null };
}

export const ITEM_EVENT_LIMITS = { maxEvents: 2_000, maxBytes: 1_000_000 };

interface Entry extends ItemEvent {
  bytes: number;
}

interface Ring {
  epoch: string;
  nextSeq: number;
  entries: Entry[];
  bytes: number;
  listeners: Set<Listener>;
}

interface Listener {
  event: (e: ItemEvent) => void;
  dropped?: () => void;
}

const KEY = "__bosItemEvents" as const;

function rings(): Map<string, Ring> {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, Ring>();
  return g[KEY] as Map<string, Ring>;
}

function ringOf(itemId: string): Ring {
  let ring = rings().get(itemId);
  if (!ring) {
    ring = { epoch: randomUUID(), nextSeq: 1, entries: [], bytes: 0, listeners: new Set() };
    rings().set(itemId, ring);
  }
  return ring;
}

/** Append an event for the item's app; returns its seq. It must be a JSON
 *  object within the byte bound — anything else is refused (thrown), never
 *  silently dropped. */
export function emitItemEvent(itemId: string, event: object): number {
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error(`plugin "${itemId}": an event must be a JSON object`);
  const json = JSON.stringify(event);
  const bytes = Buffer.byteLength(json);
  if (bytes > ITEM_EVENT_LIMITS.maxBytes) {
    throw new Error(`plugin "${itemId}": an event of ${bytes} bytes is too large (the limit is ${ITEM_EVENT_LIMITS.maxBytes} bytes)`);
  }
  const ring = ringOf(itemId);
  const entry: Entry = { seq: ring.nextSeq++, event: JSON.parse(json) as object, bytes };
  ring.entries.push(entry);
  ring.bytes += bytes;
  while (ring.entries.length > ITEM_EVENT_LIMITS.maxEvents || ring.bytes > ITEM_EVENT_LIMITS.maxBytes) {
    ring.bytes -= ring.entries.shift()!.bytes;
  }
  for (const listener of ring.listeners) listener.event({ seq: entry.seq, event: entry.event });
  return entry.seq;
}

/** The events after `since` — with the gap, when the ring no longer holds some
 *  of them. A cursor from another `epoch` reads from the start of this one. */
export function readItemEventsSince(itemId: string, since: number, epoch?: string): ItemEventsSince {
  const ring = ringOf(itemId);
  const oldest = ring.entries[0]?.seq ?? ring.nextSeq;
  const latest = ring.nextSeq - 1;
  const strip = (e: Entry): ItemEvent => ({ seq: e.seq, event: e.event });
  if (epoch !== undefined && epoch !== ring.epoch) {
    return { epoch: ring.epoch, oldest, latest, events: ring.entries.map(strip), gap: { missed: null } };
  }
  const missed = Math.max(0, oldest - 1 - since);
  return {
    epoch: ring.epoch,
    oldest,
    latest,
    events: ring.entries.filter((e) => e.seq > since).map(strip),
    ...(missed > 0 ? { gap: { missed } } : {}),
  };
}

/** Every event emitted from now on, and `dropped` once if the ring is dropped
 *  (the item was uninstalled — nothing will reach this listener again).
 *  Returns the unsubscribe. */
export function onItemEvent(itemId: string, cb: (e: ItemEvent) => void, dropped?: () => void): () => void {
  const ring = ringOf(itemId);
  const listener: Listener = { event: cb, dropped };
  ring.listeners.add(listener);
  return () => {
    ring.listeners.delete(listener);
  };
}

/** The item is uninstalled: its events go with it, and its listeners are told. */
export function dropItemEvents(itemId: string): void {
  const ring = rings().get(itemId);
  if (!ring) return;
  rings().delete(itemId);
  const listeners = [...ring.listeners];
  ring.listeners.clear();
  for (const listener of listeners) listener.dropped?.();
}
