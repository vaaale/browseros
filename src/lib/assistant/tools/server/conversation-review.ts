import "server-only";
import * as vfs from "@/os/vfs";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { paginateConversation, segmentIntoTurns, renderMessages, type AnyMessage } from "@/lib/agent/conversation-chunking";
import { walkConversationEvents, findConversationEvent } from "@/lib/agent/conversation-events";
import { CHATS_DIR, conversationPath, ownerOf } from "@/os/chats-dir";
import { assertCallerOwns, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import type { ToolContext } from "@/lib/assistant/tools";
import { readConversationFile } from "@/lib/assistant/conversation-store";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// Tools for the conversation-reviewer agent: read a PAST conversation
// (any conversationId, not just the caller's own) in verifiable pages, then
// submit findings. The one thing this file exists to guarantee: a review
// cannot be silently partial. submit_review_report independently recomputes
// the conversation's true page count from the live file — never trusts the
// caller's own claim of how many pages exist — and refuses to write the
// report unless every page was actually fetched. This is the same principle
// behind every "stop reporting optimistic success" fix made this session
// (web_view, buildstudio_artifact_open): the tool verifies, it doesn't trust.
//
// 031-self-healing (FR-008 / clarification Q8) changed the OUTPUT FORMAT only:
// the report is now markdown (YAML frontmatter + narrative) rather than JSON,
// matching Mode 2's `submit_diagnostics_report` so both of the reviewer's modes
// produce the same kind of artifact. Non-destructive: these reports are
// write-only human artifacts in /Documents/BOS Improvements/ — nothing in BOS
// reads them programmatically. The page-count recompute gate above is
// deliberately UNCHANGED; it is the integrity guarantee, not part of the
// format.

const REPORTS_DIR = "/Documents/BOS Improvements";

// Every span the query pair returns is capped. The whole point of these two
// tools is a response whose size is a function of how many events MATCHED, not
// of how many bytes sit underneath them — an uncapped field anywhere reopens
// exactly the hole conversation_page has.
const QUERY_PAGE_SIZE = 50;
const QUERY_INPUT_CHARS = 300;
const EVENT_INPUT_CHARS = 4_000;
const EVENT_RESULT_CHARS = 20_000;

/** Truncate with the omission stated. Never silent: a review cites what it
 *  read, so "this is all of it" and "this is the first 20k of it" must be
 *  distinguishable in the evidence itself. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated — ${text.length - max} of ${text.length} characters omitted]`;
}

interface ConversationFile {
  id?: string;
  title?: string;
  agentId?: string;
  messages?: AnyMessage[];
}

/** The conversation's file, or undefined when there is no such conversation —
 *  the store's one reader, so a damaged conversation is an error here too,
 *  never "No conversation found". */
/** Why this run may not read that conversation, or null when it may.
 *
 *  The caller is the RUN's OWN conversation (059 §3.4): a review tool running
 *  in a BOS chat is BOS, one running inside an item's conversation is that
 *  item. Checked BEFORE the file is looked for, so a refusal is never
 *  indistinguishable from "no such conversation" — and so a refusal cannot
 *  confirm, by its wording, that a conversation exists (FR-009). */
function ownershipRefusal(conversationId: string, ctx: ToolContext): string | null {
  try {
    assertCallerOwns(conversationId, ownerOf(ctx.conversationId));
    return null;
  } catch (err) {
    if (err instanceof ConversationNotYoursError) return err.message;
    throw err;
  }
}

async function loadConversationFile(conversationId: string): Promise<ConversationFile | undefined> {
  return (await readConversationFile(conversationId)) as ConversationFile | undefined;
}

/** Best-effort: which sub-agents this conversation delegated to, mined from
 *  agent_delegate/dev_delegate tool-call arguments (delegated runs don't tag
 *  their own messages with an agent id — see agent-loop.ts's blank inner
 *  transcript — so this is the only signal available from the transcript
 *  alone). Not exhaustive; a genuinely thorough review still reads the
 *  content and sees who was delegated to. */
function collectDelegatedAgents(messages: AnyMessage[]): string[] {
  const ids = new Set<string>();
  for (const m of messages) {
    const calls = Array.isArray(m?.toolCalls) ? m.toolCalls : [];
    for (const c of calls) {
      if (!c || typeof c !== "object") continue;
      const call = c as { name?: unknown; toolName?: unknown; input?: unknown; arguments?: unknown };
      const name = String(call.name ?? call.toolName ?? "");
      if (name !== "agent_delegate" && name !== "dev_delegate") continue;
      let input = (call.input ?? call.arguments ?? {}) as Record<string, unknown> | string;
      if (typeof input === "string") {
        // Arguments that are not JSON name no agent.
        input = (parseJsonOrUndefined(input) as Record<string, unknown> | undefined) ?? {};
      }
      const agentId = String((input as Record<string, unknown>).agent ?? "").trim();
      if (agentId) ids.add(agentId);
      else if (name === "dev_delegate") ids.add("developer");
    }
  }
  return Array.from(ids);
}

// ── Markdown rendering (031-self-healing FR-008 / Q8) ───────────────────────
//
// The agent still submits the same structured `report` object — that shape is
// the contract the skill documents and the thing that keeps a review
// comparable across conversations. Only the SAVED artifact changed: it is
// rendered here into markdown, so the file a human opens reads like a document
// instead of a JSON dump. Anything the agent included that this renderer
// doesn't know about is appended verbatim under "Additional fields" rather
// than dropped — losing part of a review to make the output tidy would be the
// wrong trade.

interface ReviewRenderInput {
  reviewId: string;
  conversationId: string;
  conversationTitle: string;
  reviewedAt: string;
  totalPages: number;
  report: Record<string, unknown>;
}

function yamlScalar(value: unknown): string {
  return JSON.stringify(String(value ?? ""));
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") : [];
}

function str(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

function renderProposedChange(change: Record<string, unknown>, index: number): string[] {
  const lines: string[] = [];
  const id = str(change, "changeId") || `C${index + 1}`;
  lines.push(`#### Proposed change ${id} — ${str(change, "artifactType") || "unknown artifact"}`);
  lines.push("");
  if (str(change, "targetPath")) lines.push(`- **Target**: \`${str(change, "targetPath")}\``);
  if (str(change, "changeType")) lines.push(`- **Change type**: ${str(change, "changeType")}`);
  lines.push(`- **Approved**: ${change.approved === null || change.approved === undefined ? "null (a human decides)" : String(change.approved)}`);
  if (str(change, "rationale")) {
    lines.push("");
    lines.push(str(change, "rationale"));
  }
  const before = str(change, "before");
  const after = str(change, "after");
  if (before) {
    lines.push("");
    lines.push("**Before**");
    lines.push("");
    lines.push("```text");
    lines.push(before);
    lines.push("```");
  }
  if (after) {
    lines.push("");
    lines.push("**After**");
    lines.push("");
    lines.push("```text");
    lines.push(after);
    lines.push("```");
  }
  return lines;
}

export function renderReviewMarkdown(input: ReviewRenderInput): string {
  const r = input.report;
  const known = new Set(["summary", "primaryAgentId", "delegatedAgentIds", "findings", "newSkillProposals"]);
  const frontmatter = [
    "---",
    `reviewId: ${yamlScalar(input.reviewId)}`,
    `conversationId: ${yamlScalar(input.conversationId)}`,
    `conversationTitle: ${yamlScalar(input.conversationTitle)}`,
    `reviewedAt: ${input.reviewedAt}`,
    `totalPages: ${input.totalPages}`,
    "status: pending-approval",
    `mode: behavioral-review`,
    ...(str(r, "primaryAgentId") ? [`primaryAgentId: ${yamlScalar(str(r, "primaryAgentId"))}`] : []),
    "---",
  ];

  const body: string[] = [`# Conversation review — ${input.conversationTitle}`, ""];
  body.push(`Reviewed all ${input.totalPages} page(s) of \`${input.conversationId}\`.`, "");
  if (str(r, "summary")) {
    body.push("## Summary", "", str(r, "summary"), "");
  }
  const delegated = Array.isArray(r.delegatedAgentIds) ? r.delegatedAgentIds.map((a) => String(a)) : [];
  if (str(r, "primaryAgentId") || delegated.length) {
    body.push("## Agents involved", "");
    if (str(r, "primaryAgentId")) body.push(`- **Primary**: ${str(r, "primaryAgentId")}`);
    if (delegated.length) body.push(`- **Delegated to**: ${delegated.join(", ")}`);
    body.push("");
  }

  const findings = asArray(r.findings);
  body.push("## Findings", "");
  if (findings.length === 0) {
    body.push("No behavioral issues found — that is a valid outcome, not an incomplete review.", "");
  } else {
    for (const f of findings) {
      const id = str(f, "id");
      body.push(`### ${id ? `${id} — ` : ""}${str(f, "title") || "(untitled finding)"}`, "");
      const meta = [
        str(f, "severity") ? `**Severity**: ${str(f, "severity")}` : "",
        str(f, "category") ? `**Category**: ${str(f, "category")}` : "",
      ].filter(Boolean);
      if (meta.length) body.push(meta.join(" · "), "");
      if (str(f, "description")) body.push(str(f, "description"), "");
      const evidence = asArray(f.evidence);
      if (evidence.length) {
        body.push("**Evidence**", "");
        for (const e of evidence) {
          body.push(`- page ${str(e, "page") || "?"} (${str(e, "role") || "?"}): ${str(e, "excerpt")}`);
        }
        body.push("");
      }
      if (str(f, "rootCause")) body.push("**Root cause**", "", str(f, "rootCause"), "");
      const changes = asArray(f.proposedChanges);
      changes.forEach((c, i) => {
        body.push(...renderProposedChange(c, i), "");
      });
    }
  }

  const proposals = asArray(r.newSkillProposals);
  if (proposals.length) {
    body.push("## New skill proposals", "");
    for (const p of proposals) {
      body.push(`### ${str(p, "proposedId") || "(unnamed)"}`, "");
      if (str(p, "rationale")) body.push(str(p, "rationale"), "");
      if (str(p, "outline")) body.push("**Outline**", "", str(p, "outline"), "");
    }
  }

  const extra = Object.keys(r).filter((k) => !known.has(k));
  if (extra.length) {
    body.push("## Additional fields", "");
    body.push("```json");
    body.push(JSON.stringify(Object.fromEntries(extra.map((k) => [k, r[k]])), null, 2));
    body.push("```", "");
  }

  return `${frontmatter.join("\n")}\n\n${body.join("\n").trimEnd()}\n`;
}

export function conversationReviewTools(): Record<string, AssistantTool> {
  return {
    conversation_overview: serverTool(
      "conversation_overview",
      "Get the shape of a past conversation BEFORE reviewing it: title, primary agent, sub-agents it delegated to, and total pages (see conversation_page). Call this first, every time — it tells you exactly how many pages you must cover; guessing is what leads to a review that silently stops partway through.",
      schema({ conversationId: p.str(`The conversation id, e.g. "c-abc123" — the file is ${CHATS_DIR}/<id>.json.`) }, ["conversationId"]),
      async (input, ctx) => {
        const id = String(input.conversationId ?? "").trim();
        if (!id) return "No conversationId provided.";
        const refusal = ownershipRefusal(id, ctx);
        if (refusal) return refusal;
        const file = await loadConversationFile(id);
        if (!file) return `No conversation found at ${conversationPath(id)}.`;
        const messages = Array.isArray(file.messages) ? file.messages : [];
        const totalPages = paginateConversation(messages).length;
        return JSON.stringify(
          {
            conversationId: id,
            title: file.title ?? "(untitled)",
            primaryAgentId: file.agentId ?? "(unknown)",
            delegatedAgentIds: collectDelegatedAgents(messages),
            totalMessages: messages.length,
            totalTurns: segmentIntoTurns(messages).length,
            totalPages,
            instructions:
              totalPages > 0
                ? `Call conversation_page for EVERY page from 1 to ${totalPages} before calling submit_review_report — it will refuse to save if any page is missing.`
                : "This conversation has no messages to review.",
          },
          null,
          2,
        );
      },
    ),

    conversation_page: serverTool(
      "conversation_page",
      "Fetch ONE page (1-indexed) of a conversation's transcript, condensed for review — role, content, and tool calls/results per message, turn-safe (a tool call is never separated from its result). Call conversation_overview first to learn how many pages exist. You must fetch every page before submit_review_report will accept the review.",
      schema(
        {
          conversationId: p.str("The conversation id."),
          page: p.num("1-indexed page number, from conversation_overview's totalPages."),
        },
        ["conversationId", "page"],
      ),
      async (input, ctx) => {
        const id = String(input.conversationId ?? "").trim();
        const page = Number(input.page);
        if (!id) return "No conversationId provided.";
        const refusal = ownershipRefusal(id, ctx);
        if (refusal) return refusal;
        const file = await loadConversationFile(id);
        if (!file) return `No conversation found at ${conversationPath(id)}.`;
        const messages = Array.isArray(file.messages) ? file.messages : [];
        const pages = paginateConversation(messages);
        if (!Number.isInteger(page) || page < 1 || page > pages.length) {
          return `Invalid page ${input.page} — this conversation has ${pages.length} page(s) (1-${pages.length}). Call conversation_overview if you're unsure of the range.`;
        }
        const content = pages[page - 1].map((turn) => renderMessages(turn)).join("\n\n---\n\n");
        return JSON.stringify({ page, totalPages: pages.length, content }, null, 2);
      },
    ),

    conversation_query: serverTool(
      "conversation_query",
      "Index a conversation's TOOL CALLS — including every call made inside a delegated sub-agent's trace — without pulling the transcript into context. Returns one small row per matching event: its `path`, the agent that made the call, the tool, the input, and how many characters its result holds (never the result itself). Filter by `tool`, by `agent`, or by a `contains` substring. REACH FOR THIS FIRST for any question of the form \"which tools did X call / how often / with what arguments\" — the response is bounded by the number of matches, so it stays small no matter how large the conversation is. Then use conversation_event on a specific `path` to read one event in full. conversation_page is for reading NARRATIVE; this is for finding evidence.",
      schema(
        {
          conversationId: p.str("The conversation id."),
          tool: p.str("Only events for this tool name (exact match). Omit for all tools."),
          agent: p.str("Only events made by this delegated agent, e.g. \"Architect Reviewer\". Use \"(root)\" for the main loop's own calls."),
          contains: p.str("Only events whose input or result contains this substring (case-insensitive)."),
          page: p.num("1-indexed page over the MATCHES, when there are more than fit one response."),
        },
        ["conversationId"],
      ),
      async (input, ctx) => {
        const id = String(input.conversationId ?? "").trim();
        if (!id) return "No conversationId provided.";
        const refusal = ownershipRefusal(id, ctx);
        if (refusal) return refusal;
        const file = await loadConversationFile(id);
        if (!file) return `No conversation found at ${conversationPath(id)}.`;
        const rows = walkConversationEvents(Array.isArray(file.messages) ? file.messages : []);

        const wantTool = String(input.tool ?? "").trim();
        const wantAgent = String(input.agent ?? "").trim().toLowerCase();
        const needle = String(input.contains ?? "").trim().toLowerCase();
        const matches = rows.filter((r) => {
          if (wantTool && r.tool !== wantTool) return false;
          if (wantAgent && r.agent.toLowerCase() !== wantAgent) return false;
          if (needle) {
            const hay = `${JSON.stringify(r.input ?? "")}\n${r.result ?? ""}`.toLowerCase();
            if (!hay.includes(needle)) return false;
          }
          return true;
        });

        const totalPages = Math.max(1, Math.ceil(matches.length / QUERY_PAGE_SIZE));
        const page = Number.isInteger(Number(input.page)) && Number(input.page) >= 1 ? Number(input.page) : 1;
        if (page > totalPages) {
          return `Invalid page ${page} — ${matches.length} match(es) span ${totalPages} page(s) (1-${totalPages}).`;
        }
        const slice = matches.slice((page - 1) * QUERY_PAGE_SIZE, page * QUERY_PAGE_SIZE);

        return JSON.stringify(
          {
            conversationId: id,
            totalEvents: rows.length,
            totalMatches: matches.length,
            page,
            totalPages,
            matches: slice.map((r) => ({
              path: r.path,
              agent: r.agent,
              tool: r.tool,
              // The INPUT is what identifies a call, so it is worth carrying —
              // but a file_write's arguments can be tens of KB on their own, so
              // it is capped here like any other untrusted span.
              input: clip(typeof r.input === "string" ? r.input : JSON.stringify(r.input ?? null), QUERY_INPUT_CHARS),
              resultChars: (r.result ?? "").length,
              ...(r.status ? { status: r.status } : {}),
            })),
            instructions:
              matches.length === 0
                ? "No events matched. Widen the filter, or call with only `conversationId` to see every tool this conversation used."
                : "Read any one of these in full with conversation_event(conversationId, path).",
          },
          null,
          2,
        );
      },
    ),

    conversation_event: serverTool(
      "conversation_event",
      "Read ONE tool-call event in full — its input and its result — addressed by the `path` that conversation_query returned (e.g. `m106.e203`). This is how you cite evidence: fetch the specific call you are making a claim about rather than the page it happens to sit on. An oversized result is truncated with the omitted character count stated explicitly; a truncated result is still real evidence, a silently shortened one is not.",
      schema(
        {
          conversationId: p.str("The conversation id."),
          path: p.str("An event path from conversation_query, e.g. `m3.t0.e1`."),
        },
        ["conversationId", "path"],
      ),
      async (input, ctx) => {
        const id = String(input.conversationId ?? "").trim();
        const path = String(input.path ?? "").trim();
        if (!id) return "No conversationId provided.";
        if (!path) return "No path provided — get one from conversation_query.";
        const refusal = ownershipRefusal(id, ctx);
        if (refusal) return refusal;
        const file = await loadConversationFile(id);
        if (!file) return `No conversation found at ${conversationPath(id)}.`;
        const row = findConversationEvent(Array.isArray(file.messages) ? file.messages : [], path);
        if (!row) {
          return `No event at path \`${path}\` in ${id}. Paths come from conversation_query — they are not guessable, and they change meaning between conversations.`;
        }
        const result = row.result ?? "";
        return JSON.stringify(
          {
            path: row.path,
            agent: row.agent,
            tool: row.tool,
            ...(row.status ? { status: row.status } : {}),
            input: clip(typeof row.input === "string" ? row.input : JSON.stringify(row.input ?? null, null, 2), EVENT_INPUT_CHARS),
            resultChars: result.length,
            result: clip(result, EVENT_RESULT_CHARS),
          },
          null,
          2,
        );
      },
    ),

    submit_review_report: serverTool(
      "submit_review_report",
      'Finalize and save a conversation-behavior review report as markdown to /Documents/BOS Improvements/<reviewId>.md. REFUSES to save, with the specific reason, unless BOTH hold: (1) `eventsIndexed` matches this conversation\'s real tool-call count, recomputed here from the live file — that number comes from one unfiltered `conversation_query`, so proving you surveyed the whole conversation is cheap; and (2) every finding cites at least one event `path` that actually RESOLVES. Coverage is proven by evidence, not by bookkeeping: the old gate counted PAGES FETCHED, which a review holding no page content at all could satisfy, and which forced fetching pages too large to fit a context window. `pagesReviewed` is optional narrative context now, never a refusal. See the agent-behavior-review skill for the `report` object\'s expected shape.',
      schema(
        {
          conversationId: p.str("The conversation id this review is for."),
          reviewId: p.str('A short, descriptive slug for this review, e.g. "build-studio-webdav-2026-08-02" — used as the output filename.'),
          eventsIndexed: p.num("`totalEvents` from an unfiltered conversation_query on this conversation — your proof that you surveyed all of it. Recomputed here."),
          pagesReviewed: {
            type: "array",
            items: { type: "number" },
            description: "Optional: page numbers you also read for narrative context. Not a gate.",
          },
          report: p.obj("The review report object — summary, findings[] (each with citations:[{path}] naming the events that evidence it), newSkillProposals[]. See the agent-behavior-review skill for the exact schema."),
        },
        ["conversationId", "reviewId", "eventsIndexed", "report"],
      ),
      async (input, ctx) => {
        const conversationId = String(input.conversationId ?? "").trim();
        const reviewId = String(input.reviewId ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
        if (!conversationId) return "No conversationId provided.";
        if (!reviewId) return "No reviewId provided.";
        const refusal = ownershipRefusal(conversationId, ctx);
        if (refusal) return refusal;
        const file = await loadConversationFile(conversationId);
        if (!file) return `No conversation found at ${conversationPath(conversationId)}.`;
        const messages = Array.isArray(file.messages) ? file.messages : [];
        const totalPages = paginateConversation(messages).length;

        // Gate 1 — the SURVEY, recomputed. Same "verify, don't trust" principle
        // the page-count gate had, moved onto a number the reviewer can obtain
        // in ONE bounded call instead of by fetching the whole transcript.
        const rows = walkConversationEvents(messages);
        const claimed = Number(input.eventsIndexed);
        if (!Number.isInteger(claimed) || claimed !== rows.length) {
          return (
            `Cannot submit — eventsIndexed is ${input.eventsIndexed}, but this conversation has ${rows.length} tool-call event(s). ` +
            `Call conversation_query(conversationId) with no filter and pass its totalEvents. That one call surveys the whole ` +
            `conversation; you do not need to fetch pages to satisfy this.`
          );
        }

        // Gate 2 — the EVIDENCE. A finding without a resolvable citation is the
        // thing this tool exists to refuse: the old gate would have saved a
        // report whose author held no transcript content at all.
        const reportObj = typeof input.report === "object" && input.report ? (input.report as Record<string, unknown>) : {};
        const findings = asArray(reportObj.findings);
        const known = new Set(rows.map((r) => r.path));
        for (const finding of findings) {
          const label = str(finding, "title") || str(finding, "summary") || "(untitled finding)";
          const citations = asArray(finding.citations)
            .map((c) => str(c, "path"))
            .filter(Boolean);
          if (citations.length === 0) {
            return (
              `Cannot submit — the finding "${label}" cites no evidence. Every finding needs at least one ` +
              `citations:[{path}] naming an event from conversation_query, so a reader can check it.`
            );
          }
          const bogus = citations.filter((path) => !known.has(path));
          if (bogus.length > 0) {
            return (
              `Cannot submit — the finding "${label}" cites ${bogus.length} path(s) that do not exist in this conversation: ` +
              `${bogus.join(", ")}. Paths come from conversation_query; a path that resolves to nothing is not evidence.`
            );
          }
        }

        const reportBody = reportObj;
        await vfs.mkdir(REPORTS_DIR);
        const outPath = `${REPORTS_DIR}/${reviewId}.md`;
        await vfs.writeText(
          outPath,
          renderReviewMarkdown({
            reviewId,
            conversationId,
            conversationTitle: file.title ?? "(untitled)",
            reviewedAt: new Date().toISOString(),
            totalPages,
            report: reportBody,
          }),
        );
        return `Saved review report to ${outPath} (${rows.length} event(s) surveyed, ${findings.length} finding(s), all citations resolved).`;
      },
    ),
  };
}
