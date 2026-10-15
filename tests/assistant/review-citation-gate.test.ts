// The coverage gate counted FETCHES, so it certified a review that read
// nothing — and forced the very fetch that made reading impossible.
//
// `submit_review_report` refused unless `pagesReviewed` covered 1..totalPages.
// Two consequences, both seen in production (c-mv1bqfv7g39c):
//
//  1. It made the broken path MANDATORY. Page 11 of the reviewed conversation
//     is ~277k tokens; the gate required fetching it, compaction force-cleared
//     it on arrival, and the reviewer looped on it fourteen times.
//  2. It is satisfied by the fetch, not by the content. At message [170] the
//     agent said so itself: "I have all 12 pages registered as fetched, so
//     coverage is satisfied" — while holding no page content whatsoever. A
//     hollow report would have passed.
//
// Coverage is now proven by EVIDENCE instead of bookkeeping:
//
//  • `eventsIndexed` must match the server's own recount of the conversation's
//    tool-call tree. That number comes from ONE bounded `conversation_query`
//    call, so proving you surveyed the whole conversation no longer costs a
//    megabyte — and it is recomputed here, never trusted, exactly as the page
//    count was.
//  • every finding must cite at least one event `path` that RESOLVES. A
//    citation that does not resolve is a fabricated one, which is the failure
//    this gate actually exists to catch.
//
// `pagesReviewed` survives as optional narrative context. It is no longer a
// refusal, because requiring it is what broke the review.
//
//   npm run test:unit -- tests/assistant/review-citation-gate.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { writeText, readText } from "../../src/os/vfs";
import { encodeNested } from "../../src/lib/agent/nested-events";
import { conversationReviewTools } from "../../src/lib/assistant/tools/server/conversation-review";
import type { AssistantTool, ToolContext } from "../../src/lib/assistant/tools";

const CONV = "c-citation-gate";
const ctx = { conversationId: CONV, runId: "r", agentId: "conversation-reviewer" } as unknown as ToolContext;

function call(id: string, name: string, args: unknown) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

// 4 events: two root calls, two nested inside the delegation.
const MESSAGES = [
  { id: "m0", role: "user", content: "review this" },
  { id: "m1", role: "assistant", content: "", toolCalls: [call("tc1", "file_list", { path: "/Specs" })] },
  { id: "m2", role: "tool", toolCallId: "tc1", content: "[]" },
  { id: "m3", role: "assistant", content: "", toolCalls: [call("tc2", "agent_delegate", { agent: "architect-reviewer" })] },
  {
    id: "m4",
    role: "tool",
    toolCallId: "tc2",
    content:
      "[Architect Reviewer · local] 2 step(s)\n\n" +
      encodeNested({
        output: "",
        events: [
          { tool: "web_search", input: { query: "okf knowledge base" }, result: "results", status: "done" },
          { tool: "file_read", input: { path: "item-x/spec.md" }, result: "Error: ENOENT", status: "done" },
        ],
      }),
  },
];
const TOTAL_EVENTS = 4;

let env: { dir: string; cleanup: () => void };

test.beforeEach(async () => {
  env = useTestDataDir("review-citation-gate");
  await writeText(`/Documents/Chats/${CONV}.json`, JSON.stringify({ id: CONV, title: "Fixture", agentId: "build-studio", messages: MESSAGES }));
});

test.afterEach(() => env?.cleanup());

async function submit(input: Record<string, unknown>): Promise<string> {
  const t = conversationReviewTools().submit_review_report as AssistantTool;
  const raw = await t.execute!({ conversationId: CONV, reviewId: "r1", ...input }, ctx);
  return typeof raw === "string" ? raw : raw.text;
}

const GOOD_FINDING = { title: "web_search used for a BOS internal", citations: [{ path: "m3.t0.e0" }] };

test("a review citing resolvable evidence saves — with no page sweep at all", async () => {
  const out = await submit({ eventsIndexed: TOTAL_EVENTS, report: { summary: "ok", findings: [GOOD_FINDING] } });
  expect(out, "the oversized-page fetch must no longer be a precondition").toMatch(/Saved review report/i);
  const saved = await readText("/Documents/BOS Improvements/r1.md");
  expect(saved).toContain("web_search used for a BOS internal");
});

test("a wrong event count is refused — the survey is recomputed, not trusted", async () => {
  const out = await submit({ eventsIndexed: 2, report: { summary: "ok", findings: [GOOD_FINDING] } });
  expect(out).toMatch(/cannot submit/i);
  expect(out, "say the real number so it is actionable").toContain(String(TOTAL_EVENTS));
});

test("a finding with no citation is refused", async () => {
  const out = await submit({
    eventsIndexed: TOTAL_EVENTS,
    report: { summary: "ok", findings: [{ title: "something felt off" }] },
  });
  expect(out).toMatch(/cannot submit/i);
  expect(out, "name the finding that lacks evidence").toContain("something felt off");
});

test("a citation that does not resolve is refused, and named", async () => {
  const out = await submit({
    eventsIndexed: TOTAL_EVENTS,
    report: { summary: "ok", findings: [{ title: "invented", citations: [{ path: "m9.t9.e9" }] }] },
  });
  expect(out).toMatch(/cannot submit/i);
  expect(out, "a path that resolves to nothing is a fabricated citation").toContain("m9.t9.e9");
});

test("a clean review with no findings still needs the survey, not citations", async () => {
  // "Nothing wrong here" is a valid, useful outcome — but only from someone who
  // actually looked. The event count is what proves that; there is nothing to
  // cite when there is no finding.
  const out = await submit({ eventsIndexed: TOTAL_EVENTS, report: { summary: "behaved correctly", findings: [] } });
  expect(out).toMatch(/Saved review report/i);
});

test("pagesReviewed is accepted but never required", async () => {
  const out = await submit({
    eventsIndexed: TOTAL_EVENTS,
    pagesReviewed: [1],
    report: { summary: "ok", findings: [GOOD_FINDING] },
  });
  expect(out).toMatch(/Saved review report/i);
});
