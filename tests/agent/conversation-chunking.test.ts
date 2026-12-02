// chunkTurns' contract: every chunk renders within the budget it was given,
// the chunks cover the slice in order, and a tool result is never separated
// from the call it answers. It used to keep a turn over the budget as one
// chunk ("still attempted rather than silently dropped") — a memory review
// that could never fit, sent again every two minutes (see
// memory-fast-loop-oversized-turn.test.ts for the production case).
//
//   npm run test:unit -- tests/agent/conversation-chunking.test.ts

import { test, expect } from "@playwright/test";
import { chunkTurns, renderMessages, segmentIntoTurns, type AnyMessage } from "../../src/lib/agent/conversation-chunking";
import { encodeNested, NESTED_MARKER } from "../../src/lib/agent/nested-events";

const BUDGET = 5_000;

function call(id: string, args = "{}"): AnyMessage["toolCalls"] {
  return [{ id, type: "function", function: { name: "probe", arguments: args } }];
}

function check(slice: AnyMessage[], budget: number): AnyMessage[][] {
  const chunks = chunkTurns(segmentIntoTurns(slice), budget);
  for (const c of chunks) expect(renderMessages(c).length, "a chunk renders within the budget").toBeLessThanOrEqual(budget);
  expect(chunks.flat().map((m) => m.id), "every message, once, in order").toEqual(slice.map((m) => m.id));
  for (const c of chunks) {
    const calls = new Set(c.flatMap((m) => (m.toolCalls ?? []).map((tc) => (tc as { id: string }).id)));
    for (const m of c) if (m.role === "tool") expect(calls.has(m.toolCallId!), `result ${m.id} is with its call`).toBe(true);
  }
  return chunks;
}

test("turns that fit are packed whole", () => {
  const slice: AnyMessage[] = [];
  for (let i = 0; i < 6; i++) slice.push({ id: `u${i}`, role: "user", content: "q".repeat(600) }, { id: `a${i}`, role: "assistant", content: "a".repeat(600) });
  const chunks = check(slice, BUDGET);
  for (const c of chunks) expect(c[0].role, "a chunk of whole turns starts at a user message").toBe("user");
});

test("a turn over the budget is split between tool calls, never inside one", () => {
  const slice: AnyMessage[] = [{ id: "u", role: "user", content: "go" }];
  for (let i = 0; i < 8; i++) {
    slice.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: call(`c${i}`) });
    slice.push({ id: `t${i}`, role: "tool", toolCallId: `c${i}`, content: "r".repeat(1_500) });
  }
  const chunks = check(slice, BUDGET);
  expect(chunks.length).toBeGreaterThan(1);
  expect(renderMessages(chunks.flat())).not.toContain("elided");
});

test("one message over the budget is cut in the middle, and says so", () => {
  const big = `HEAD${"x".repeat(50_000)}TAIL`;
  const slice: AnyMessage[] = [
    { id: "u", role: "user", content: "go" },
    { id: "a", role: "assistant", content: "", toolCalls: call("c1") },
    { id: "t", role: "tool", toolCallId: "c1", content: big },
  ];
  const text = renderMessages(check(slice, BUDGET).flat());
  expect(text).toContain("HEAD");
  expect(text).toContain("TAIL");
  expect(text).toMatch(/\d+ characters elided/);
});

test("a tool call whose arguments are over the budget is cut too, keeping its id", () => {
  const slice: AnyMessage[] = [
    { id: "u", role: "user", content: "write it" },
    { id: "a", role: "assistant", content: "", toolCalls: call("c1", JSON.stringify({ path: "/a.html", content: "<p>".repeat(20_000) })) },
    { id: "t", role: "tool", toolCallId: "c1", content: "ok" },
  ];
  const chunks = check(slice, BUDGET);
  expect(renderMessages(chunks.flat())).toMatch(/\d+ characters elided/);
});

test("a call answered by several results stays together even when only cutting fits it", () => {
  const slice: AnyMessage[] = [
    { id: "u", role: "user", content: "go" },
    { id: "a", role: "assistant", content: "", toolCalls: [...call("c1")!, ...call("c2")!] },
    { id: "t1", role: "tool", toolCallId: "c1", content: "1".repeat(8_000) },
    { id: "t2", role: "tool", toolCallId: "c2", content: "2".repeat(8_000) },
  ];
  check(slice, BUDGET);
});

// A delegation's stored result carries the nested card tree after its report
// (`BOS-NESTED{…}`, every nested tool output — 2 MB for one review on
// bos-bosin, 2026-11-26). renderMessages feeds the memory loops and the
// conversation-review tools: they read the report, not the tree.
test("a delegation result renders as its report, without the nested card tree", () => {
  const delegation: AnyMessage[] = [
    { id: "a", role: "assistant", content: "", toolCalls: call("d1") },
    {
      id: "t",
      role: "tool",
      toolCallId: "d1",
      content: `[Reviewer · local] 3 step(s)\n\nREPORT-SENTINEL${encodeNested({ events: [{ tool: "file_read", result: "BULK-SENTINEL" }], output: "REPORT-SENTINEL" })}`,
    },
  ];
  const rendered = renderMessages(delegation);
  expect(rendered).toContain("REPORT-SENTINEL");
  expect(rendered).not.toContain("BULK-SENTINEL");
  expect(rendered).not.toContain(NESTED_MARKER);
});
