// The reviewer could not reach the evidence it was sent to review.
//
// Production conversation c-mv0mjvnehmgx paginates into 12 pages, of which
// page 11 renders to 1,108,956 chars (~277k tokens) — 90% of the whole context
// budget in ONE tool result, because `paginateConversation` never splits a
// single turn and 86% of that turn's bytes are two `agent_delegate` results.
// Compaction's rung-3 force-clear blanked it on arrival every time, the
// placeholder said "re-run the tool if the output is needed again", and the
// conversation-reviewer fetched page 11 FOURTEEN times without ever seeing a
// line of it (c-mv1bqfv7g39c, messages 126–172).
//
// The evidence it actually needed — "which tools did the architect-reviewer
// call, and with what arguments" — is a few hundred bytes. It is unreachable
// only because the sole way in returns the whole transcript as prose.
//
// `conversation_query` walks the SAME tree as an index: one small row per
// matching event carrying a PATH, never the bulk content. `conversation_event`
// then fetches exactly one event by that path. The contract that matters, and
// the one `conversation_page` lacks: a query response is bounded by the number
// of MATCHES, never by the size of the transcript underneath it.
//
//   npm run test:unit -- tests/assistant/conversation-event-query.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { writeText } from "../../src/os/vfs";
import { encodeNested } from "../../src/lib/agent/nested-events";
import { walkConversationEvents } from "../../src/lib/agent/conversation-events";
import { conversationReviewTools } from "../../src/lib/assistant/tools/server/conversation-review";
import type { AssistantTool, ToolContext } from "../../src/lib/assistant/tools";

const CONV = "c-query-fixture";
const ctx = { conversationId: CONV, runId: "run-q", agentId: "conversation-reviewer" } as unknown as ToolContext;

/** Stands in for the 447 KB architect-reviewer result: one nested event whose
 *  own payload is far larger than any context window. */
const HUGE = "x".repeat(1_000_000);

function call(id: string, name: string, args: unknown) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const MESSAGES = [
  { id: "m0", role: "user", content: "verify the design" },
  { id: "m1", role: "assistant", content: "", toolCalls: [call("tc1", "run_command", { cmd: "ls" })] },
  { id: "m2", role: "tool", toolCallId: "tc1", content: "ok" },
  { id: "m3", role: "assistant", content: "", toolCalls: [call("tc2", "agent_delegate", { agent: "architect-reviewer" })] },
  {
    id: "m4",
    role: "tool",
    toolCallId: "tc2",
    content:
      "[Architect Reviewer · local] 3 step(s)\n\n" +
      encodeNested({
        output: "",
        events: [
          { tool: "file_list", input: { path: "/Specs/user-apps" }, result: "Error: ENOENT", status: "done" },
          { tool: "web_search", input: { query: "okf knowledge base" }, result: HUGE, status: "done" },
          {
            tool: "agent_delegate",
            input: { agent: "deep" },
            result: "sub done",
            status: "done",
            nested: [{ tool: "file_read", input: { path: "/a.md" }, result: "deep result", status: "done" }],
          },
        ],
      }),
  },
];

let env: { dir: string; cleanup: () => void };

test.beforeEach(async () => {
  env = useTestDataDir("conversation-event-query");
  await writeText(`${"/Documents/Chats"}/${CONV}.json`, JSON.stringify({ id: CONV, title: "Fixture", agentId: "build-studio", messages: MESSAGES }));
});

test.afterEach(() => env?.cleanup());

async function run(tool: string, input: Record<string, unknown>): Promise<string> {
  const t = conversationReviewTools()[tool] as AssistantTool | undefined;
  if (!t) throw new Error(`tool ${tool} is not registered`);
  const raw = await t.execute!(input, ctx);
  return typeof raw === "string" ? raw : raw.text;
}

test("the walker reaches root calls, nested events, and nested-of-nested", () => {
  const rows = walkConversationEvents(MESSAGES);
  expect(rows.map((r) => r.path)).toEqual([
    "m1.t0",
    "m3.t0",
    "m3.t0.e0",
    "m3.t0.e1",
    "m3.t0.e2",
    "m3.t0.e2.e0",
  ]);
  // A root call's result lives in a SEPARATE message; pairing it by toolCallId
  // is the part a naive walk gets wrong (my first sketch reported resultChars 0
  // for every root call).
  expect(rows.find((r) => r.path === "m1.t0")?.result).toBe("ok");
});

test("nested rows carry the delegated agent, root rows do not", () => {
  const rows = walkConversationEvents(MESSAGES);
  expect(rows.find((r) => r.path === "m3.t0")?.agent).toBe("(root)");
  expect(rows.find((r) => r.path === "m3.t0.e1")?.agent).toBe("Architect Reviewer");
  expect(rows.find((r) => r.path === "m3.t0.e2.e0")?.agent).toBe("Architect Reviewer");
});

test("a filtered query answers the review question in a bounded response", async () => {
    const out = await run("conversation_query", { conversationId: CONV, tool: "web_search" });
    const parsed = JSON.parse(out) as { totalMatches: number; matches: { path: string; resultChars: number }[] };

    expect(parsed.totalMatches).toBe(1);
    expect(parsed.matches[0].path).toBe("m3.t0.e1");
    expect(parsed.matches[0].resultChars).toBe(HUGE.length);

    // THE contract. The matched event's result is 1,000,000 chars; the response
    // reporting it must stay small, or we have rebuilt conversation_page.
    expect(out.length, "a query response is bounded by match COUNT, not by the bytes underneath it").toBeLessThan(5_000);
    expect(out).not.toContain(HUGE.slice(0, 2_000));
});

test("an unfiltered query indexes the whole tree, still bounded", async () => {
    const out = await run("conversation_query", { conversationId: CONV });
    const parsed = JSON.parse(out) as { totalEvents: number; totalMatches: number };
    expect(parsed.totalEvents).toBe(6);
    expect(parsed.totalMatches).toBe(6);
    expect(out.length).toBeLessThan(5_000);
});

test("conversation_event fetches one event by path, truncating with disclosure", async () => {
    const out = await run("conversation_event", { conversationId: CONV, path: "m3.t0.e1" });
    expect(out).toContain("okf knowledge base");
    // Recursion bottoms out at a leaf that can still be oversized, so the leaf
    // cap is load-bearing — and silent truncation would be a lie about evidence.
    expect(out.length).toBeLessThan(50_000);
    expect(out, "truncation must be disclosed with the omitted amount").toMatch(/truncated/i);
    expect(out).toMatch(/1000000|1,000,000/);
});

test("conversation_event on an unknown path says so instead of guessing", async () => {
    const out = await run("conversation_event", { conversationId: CONV, path: "m9.t9" });
    expect(out).toMatch(/no event/i);
    expect(out).toContain("m9.t9");
});
