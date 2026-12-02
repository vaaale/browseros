import { parseJsonOrUndefined } from "@/lib/safe-parse";
// Encodes a delegated sub-agent's events into the delegation tool result so the
// chat can render them nested under the delegation card. Marker-based so the
// human-readable summary (which the LLM reads) comes first.
//
// 045-chat-live-tool (ADR-3 / B1): the payload is a payload-SHAPE change, not a
// new event type. Each `NestedEvent` now carries its own settled `result?` /
// `status?` and its own `nested?` child list (recursion by structure), so a done
// delegation's child-card tree rebuilds from the persisted string ALONE after a
// reload (when the live progress[] is empty). The NESTED_MARKER and the
// encodeNested/parseNested entry points are unchanged; parseNested tolerates both
// the widened shape and legacy `{ tool, input }`-only payloads.

export const NESTED_MARKER = "BOS-NESTED";

export type NestedEventStatus = "running" | "done" | "cancelled";

export interface NestedEvent {
  tool: string;
  input?: unknown;
  /** The child's settled result string (present once it completed). Absent for
   *  starts-only payloads (e.g. the claude harness) and for running children. */
  result?: string;
  /** The child's terminal status. Absent on legacy starts-only entries. */
  status?: NestedEventStatus;
  /** The child's own nested child list — a child that is itself a delegation
   *  reuses its own encodeNested result here, so the tree recurses by structure. */
  nested?: NestedEvent[];
}

export interface NestedPayload {
  events: NestedEvent[];
  output: string;
}

export function encodeNested(payload: NestedPayload): string {
  return NESTED_MARKER + JSON.stringify(payload);
}

/** What a MODEL reads of a tool result: everything before the nested payload —
 *  for a delegation, its "[agent · local] N step(s)" header and report. The
 *  payload is display data (the chat's child cards) and carries every nested
 *  tool output verbatim: one review on bos-bosin was 2,040,021 characters
 *  around a ~15,000-character report, and sent to the parent's model it
 *  overflowed the context, so compaction blanked the report it had just
 *  returned (2026-11-26). Every reader that hands a transcript to a model goes
 *  through this; the stored message keeps the payload for the cards. */
export function withoutNested(value: string): string {
  const i = value.indexOf(NESTED_MARKER);
  return i === -1 ? value : value.slice(0, i);
}

export function parseNested(value: string): NestedPayload | null {
  if (typeof value !== "string") return null;
  const i = value.indexOf(NESTED_MARKER);
  if (i === -1) return null;
  const p = parseJsonOrUndefined(value.slice(i + NESTED_MARKER.length)) as NestedPayload | undefined;
  return p && Array.isArray(p.events) ? p : null;
}

// The LIVE in-flight projection of a delegation's nested work, streamed through
// the per-call tool_progress channel (ToolContext.onEvent → progress[]). It is a
// discriminated union so the card can fold it into child cards while the
// delegation is still running (FR-006/FR-016). A START is the legacy shape
// ({ tool, input } — no `type`), preserved so existing runs and the starts-only
// claude path still render; RESULT and CANCEL are discriminated by `type`.
// `callId` is the INNER call's id (when known) so the card can match a result to
// its start exactly rather than by tool name alone.
export type NestedProgressEntry =
  | { tool: string; input?: unknown; callId?: string }
  | { tool: string; type: "tool_result"; callId?: string; result: string }
  | { tool: string; type: "tool_cancelled"; callId?: string };
