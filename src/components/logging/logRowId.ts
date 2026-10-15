import type { LogRecord } from "@/lib/logging/models/log-models";

// Stable row key for the two log surfaces (039-log-viewer-card, FR-008).
//
// `LogRecord` has no id field, so derive one deterministically from the
// record's own content. Both viewers re-sort newest-first every 4 s poll; with
// the array index as the key, a record arriving at the top shifts every index
// and React reuses each row's DOM for a *different* record — which snaps every
// expanded <details> shut (the open state lives in the DOM, not in React).
// A content-derived key makes the same record keep the same row across polls.
//
// The message is folded in through a 32-bit FNV-1a hash rather than a fixed-
// length prefix: several BOS components emit long messages that share their
// first tens of characters (prefixed build/tool lines), and two such records
// logged in the same millisecond would otherwise collide into one duplicate
// React key.

function hash32(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function logRowId(record: LogRecord): string {
  const msg = record.msg ?? "";
  return `${record.ts}:${record.stream}:${record.component}:${msg.length}:${hash32(msg)}`;
}
