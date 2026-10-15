// 045-chat-live-tool (US3) — pure, framework-free presentation logic for the
// recursive tool-call card. Kept JSX-free so it is unit-testable in Node
// (tests/components/tool-card.test.ts) and reusable at every nesting depth.
//
// Covers: the header action summary (FR-012), the structured key–value arg rows
// (FR-013), the Output content-type decision (FR-014), and the projection of a
// delegation's nested work into child-card data from BOTH the terminal payload
// (parseNested, B1) and the live progress[] (US2).

import { parseMcpUi, type McpUiPayload } from "@/lib/mcp/ui";
import type { Attachment } from "@/lib/assistant/messages";
import { parseNested, type NestedEvent } from "@/lib/agent/nested-events";

export type CardStatus = "running" | "done" | "cancelled";

// A child tool-call card, built from either the terminal nested payload or the
// live progress projection. The same shape as a top-level ToolCardData (see
// ToolCallCard.tsx) so the card recurses on it identically.
export interface ChildCardData {
  callId: string;
  name: string;
  args: string;
  status: CardStatus;
  result?: string;
  progress?: unknown[];
}

// ── Arg parsing ──────────────────────────────────────────────────────────────

export function parseArgs(args: string): Record<string, unknown> {
  if (!args) return {};
  try {
    const v: unknown = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Serialize a (possibly already-parsed) input value to the card's args string. */
export function inputToString(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function truncate(s: string, max = 80): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ── Header action summary (FR-012) ───────────────────────────────────────────

const VERBS: Record<string, string> = {
  file_read: "Read file",
  file_write: "Write file",
  file_edit: "Edit file",
  file_list: "List files",
  file_grep: "Search files",
  file_mkdir: "Make directory",
  file_delete: "Delete file",
  web_search: "Web search",
  web_fetch: "Fetch URL",
  memory_search: "Memory search",
  memory_get: "Memory",
  memory_store: "Remember",
  run_command: "Run command",
  agent_delegate: "Delegate",
  dev_delegate: "Delegate",
  bos_source_read: "Read source",
  bos_source_list: "List source",
  bos_source_search: "Search source",
  docs_read: "Read doc",
  find_tools: "Find tools",
  find_agent: "Find agent",
  app_launch: "Launch app",
};

// Which argument is "the thing the tool acts on" for a given tool, in priority
// order. A tool with no recognizable primary shows a clean key–value list with
// none emphasized (spec edge case: "Args with no clear primary").
const PRIMARY_KEYS: Record<string, string[]> = {
  file_read: ["path"],
  file_write: ["path"],
  file_edit: ["path"],
  file_list: ["path"],
  file_grep: ["pattern", "path"],
  web_search: ["query"],
  web_fetch: ["url"],
  memory_search: ["query"],
  run_command: ["command"],
  agent_delegate: ["ephemeralName", "agent", "task"],
  dev_delegate: ["ephemeralName", "agent", "task"],
  bos_source_read: ["path"],
  bos_source_list: ["path"],
  bos_source_search: ["query", "pattern"],
  docs_read: ["ref", "path"],
  find_tools: ["query"],
  find_agent: ["query"],
  app_launch: ["appId", "id"],
};

const GENERIC_PRIMARY = ["path", "query", "url", "id", "command", "ref", "task", "pattern", "prompt"];

export function primaryArgKey(name: string, obj: Record<string, unknown>): string | null {
  const list = [...(PRIMARY_KEYS[name] ?? []), ...GENERIC_PRIMARY];
  for (const k of list) if (k in obj) return k;
  return null;
}

/** One-line header: a human verb (or the raw tool name as fallback) + the key
 *  argument. NEVER a raw JSON blob (FR-012, SC-006). */
export function summarizeToolCall(name: string, args: string): { title: string; detail?: string } {
  const obj = parseArgs(args);
  const detailKey = primaryArgKey(name, obj);
  const detail =
    detailKey != null && typeof obj[detailKey] === "string" && (obj[detailKey] as string).trim() !== ""
      ? truncate(obj[detailKey] as string)
      : undefined;
  return { title: VERBS[name] ?? name, detail };
}

// ── Structured key–value arg rows (FR-013) ───────────────────────────────────

export interface ArgRow {
  key: string;
  value: unknown;
  primary: boolean;
}

export function argRows(name: string, args: string): ArgRow[] {
  const obj = parseArgs(args);
  const primaryKey = primaryArgKey(name, obj);
  return Object.entries(obj).map(([key, value]) => ({ key, value, primary: key === primaryKey }));
}

// ── Output content type (FR-014) ─────────────────────────────────────────────

export type OutputMode = "mcp-ui" | "nested" | "json" | "markdown";

/** Strict JSON object/array check — a bare JSON string/number is NOT treated as
 *  a JSON blob (falls through to markdown/text), and any parse error degrades to
 *  markdown rather than throwing (spec: "ambiguous content" / "best-effort"). */
function isJsonObjectOrArray(text: string): boolean {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return false;
  try {
    const v: unknown = JSON.parse(t);
    return v !== null && typeof v === "object";
  } catch {
    return false;
  }
}

/** Fixed precedence (FR-014 / design N3): MCP-UI marker → nested-delegation
 *  marker → strict JSON object/array → markdown. */
export function detectOutputMode(result: string): OutputMode {
  if (parseMcpUi(result)) return "mcp-ui";
  if (parseNested(result)) return "nested";
  if (isJsonObjectOrArray(result)) return "json";
  return "markdown";
}

/** The app a result carries, if it carries one. */
export function mcpAppPayload(result: string): McpUiPayload | null {
  return parseMcpUi(result);
}

export interface MessageMcpApp {
  /** The tool call that produced it — a stable React key, and the frame's identity. */
  callId: string;
  ui: McpUiPayload;
}

/** The apps a turn produced, in call order.
 *
 *  This is the single decision about WHICH SURFACE owns an MCP app, and the
 *  answer is the assistant's MESSAGE — rendered inline in the main output, the
 *  way an image attachment is. An app is the answer the user asked for, not a
 *  detail of the tool call that fetched it.
 *
 *  It is emphatically NOT the tool card. Inside the card's Output section the
 *  frame was never mounted at all (that region renders `{open && children}` and
 *  defaults closed), so the app's `ui://` document was never fetched; at card
 *  level it mounted but still read as a footnote to a collapsed trace. The card
 *  keeps the trace and shows the tool's summary text — see `outputBodyMode`.
 *
 *  Only the turn's own calls are considered. An app produced inside a delegation
 *  stays with that delegation's nested card, where its provenance is visible. */
export function mcpAppsFor(cards: { callId: string; result?: string }[]): MessageMcpApp[] {
  const apps: MessageMcpApp[] = [];
  for (const c of cards) {
    const ui = c.result ? parseMcpUi(c.result) : null;
    if (ui) apps.push({ callId: c.callId, ui });
  }
  return apps;
}

export interface MessageImage {
  callId: string;
  attachment: Attachment;
}

/** The images this turn's tool calls produced, in call order.
 *
 *  Same decision, and the same answer, as `mcpAppsFor` above: an image a tool
 *  generated is the ANSWER the user asked for, so it renders in the assistant's
 *  message body — beside a user's own image attachment — not inside the tool
 *  card's Output section, which defaults collapsed and would never mount it.
 *
 *  Only `image` attachments are drawn. A `file` attachment (a PDF a tool read)
 *  still travels on the message for the model's benefit, but there is nothing
 *  useful to paint for it here. */
export function toolImagesFor(cards: { callId: string; attachments?: Attachment[] }[]): MessageImage[] {
  const images: MessageImage[] = [];
  for (const c of cards) {
    for (const a of c.attachments ?? []) {
      if (a.type === "image") images.push({ callId: c.callId, attachment: a });
    }
  }
  return images;
}

/** What the Output section should draw. Never a frame: the card owns that, and
 *  a second frame would be a second live App instance on the same window. */
export type OutputBodyMode = "app-summary" | "nested" | "json" | "markdown";

export function outputBodyMode(result: string): OutputBodyMode {
  const mode = detectOutputMode(result);
  return mode === "mcp-ui" ? "app-summary" : mode;
}

// ── Delegation → child-card projection (US2 live / B1 terminal) ──────────────

function nestedToChild(ev: NestedEvent, callId: string): ChildCardData {
  return {
    callId,
    name: ev.tool,
    args: inputToString(ev.input),
    status: ev.status ?? "done",
    result: ev.result,
  };
}

/** Terminal: rebuild the full child-card tree from the persisted nested payload
 *  (parseNested). Each child that is itself a delegation carries its own result
 *  string, so recursion is realized by the child card re-parsing its result. */
export function nestedFromTerminal(result: string, parentCallId: string): { children: ChildCardData[]; output: string } | null {
  const parsed = parseNested(result);
  if (!parsed) return null;
  return {
    children: parsed.events.map((ev, i) => nestedToChild(ev, `${parentCallId}:c${i}`)),
    output: parsed.output,
  };
}

/** Live: fold the in-flight progress[] (start/result/cancel, discriminated by
 *  type; matched by inner callId when present) into child-card data. A child
 *  that is still running keeps status "running" (and its Output shows a
 *  spinner); once its result arrives it flips done. */
export function childrenFromLive(progress: unknown[], parentCallId: string): ChildCardData[] {
  const byId = new Map<string, ChildCardData>();
  const order: string[] = [];
  let anon = 0;
  for (const raw of progress) {
    const e = raw as { tool?: string; input?: unknown; callId?: string; type?: string; result?: string };
    if (!e || typeof e.tool !== "string") continue;
    const id = e.callId ?? `${parentCallId}:t${e.tool}-${anon++}`;
    let child = byId.get(id);
    if (!child) {
      child = { callId: id, name: e.tool, args: inputToString(e.input), status: "running" };
      byId.set(id, child);
      order.push(id);
    }
    if (e.type === "tool_result") {
      child.status = "done";
      child.result = e.result;
    } else if (e.type === "tool_cancelled") {
      child.status = "cancelled";
    }
  }
  return order.map((id) => byId.get(id)!);
}
