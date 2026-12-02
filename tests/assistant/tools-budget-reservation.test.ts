// The serialized tools-array cost is reserved OUT of the compaction budget,
// the same way injections are (023-tools-budget-reservation).
//
//   npm run test:unit -- tests/assistant/tools-budget-reservation.test.ts
//
// EHS-0030: a tool-heavy session overflowed the 524 288-token window because
// the compaction budget reserved injections but NOT the tools array, which
// every provider bills on every turn. The fix folds estimateToolsTokens into
// the single `reserved` const in model-turn.ts, so the budget reflects the
// full cost of what the provider actually bills.
//
// TDD red state: T001 (estimator) and T003 (structural) MUST fail before the
// fix. T002 (integration) passes against the existing compactChatMessages knob.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { compactChatMessages } from "../../src/lib/agent/compaction/v2";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import { estimateChatTokens, estimateToolsTokens } from "../../src/lib/agent/compaction/estimate";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { ToolDeclaration } from "../../src/lib/assistant/tools";
import { stringifyOrString } from "../../src/lib/safe-parse";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("tools-budget-reservation");
  _resetCompactionConfigCache();
  await writeNamespace("plugins", {
    active: ["bos-compaction"],
    config: { "bos-compaction": { assumedContextTokens: 4096, keepToolResults: 1 } },
  });
  _resetCompactionConfigCache();
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await env.cleanup();
});

/** Tool-heavy transcript well over a small budget (same shape as
 *  injection-budget.test.ts's heavy()). */
function heavy(): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 6; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({
      id: `a${i}`,
      role: "assistant",
      content: "",
      toolCalls: [{ id: `t${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }],
    });
    messages.push({ id: `r${i}`, role: "tool", toolCallId: `t${i}`, content: `result ${i} `.repeat(800) });
    messages.push({ id: `f${i}`, role: "assistant", content: `answer ${i}` });
  }
  return messages;
}

/** Medium transcript: fits the no-tools hard-limit, but overflows the content
 *  budget once a realistic tools-array cost is added (SC-005 EHS-0030 repro). */
function medium(): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 2; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({
      id: `a${i}`,
      role: "assistant",
      content: "",
      toolCalls: [{ id: `t${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }],
    });
    messages.push({ id: `r${i}`, role: "tool", toolCallId: `t${i}`, content: `filler ${i} `.repeat(500) });
    messages.push({ id: `f${i}`, role: "assistant", content: `answer ${i}` });
  }
  return messages;
}

/** Serialized chars of a tools array using the same textLength semantics the
 *  estimator uses — so the SC-003 lower-bound assertion is implementation-free. */
function toolChars(tools: ToolDeclaration[]): number {
  let total = 0;
  for (const t of tools) {
    total += t.name.length;
    total += typeof t.description === "string" ? t.description.length : stringifyOrString(t.description).length;
    total += typeof t.parameters === "string" ? t.parameters.length : stringifyOrString(t.parameters).length;
  }
  return total;
}

// ── T001: estimator unit tests ────────────────────────────────────────────────
// RED state: estimateToolsTokens is not yet exported → "not a function".

test("FR-003: estimateToolsTokens([]) is exactly 0 (empty tools array)", () => {
  expect(estimateToolsTokens([])).toBe(0);
});

test("estimateToolsTokens is pure: repeated calls on the same array return the same value", () => {
  const tools: ToolDeclaration[] = [
    { name: "read_file", description: "Read a file from the VFS.", parameters: { type: "object", properties: { path: { type: "string" } } } },
  ];
  expect(estimateToolsTokens(tools)).toBe(estimateToolsTokens(tools));
});

test("SC-003: set B (long desc + nested params) > set A (short desc + empty params)", () => {
  const A: ToolDeclaration[] = [{ name: "a", description: "short", parameters: {} }];
  const B: ToolDeclaration[] = [
    {
      name: "b",
      description: "x".repeat(500),
      parameters: {
        type: "object",
        properties: {
          key1: { type: "string", description: "a".repeat(100) },
          key2: { type: "number", description: "b".repeat(100) },
          key3: { type: "array", items: { type: "string" } },
        },
        required: ["key1"],
      },
    },
  ];
  expect(
    estimateToolsTokens(B),
    "large nested params + long desc must estimate more tokens than empty params + short desc"
  ).toBeGreaterThan(estimateToolsTokens(A));
});

test("SC-003: estimateToolsTokens(tools) >= ceil(L/4) — the shared chars/4 model never under-counts", () => {
  // L computed with the same textLength semantics (name.length + desc.length +
  // JSON.stringify(params).length) so the assertion holds for any correct
  // implementation of estimateToolsTokens that uses the shared model.
  const tools: ToolDeclaration[] = [
    {
      name: "web_fetch",
      description: "Fetch a URL from the internet and return its HTML content as plain text.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", format: "uri", description: "The target URL to fetch" },
          method: { type: "string", enum: ["GET", "POST"], description: "HTTP method to use" },
          timeoutMs: { type: "number", description: "Timeout in milliseconds", default: 30000 },
        },
        required: ["url"],
      },
    },
    {
      name: "code_search",
      description: "Search the current repository's source code files with a regular expression pattern and return matching file paths with line numbers.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression pattern to search for" },
          path: { type: "string", description: "Subdirectory to search within" },
          include: { type: "string", description: "File glob pattern to include (e.g. '*.ts')" },
        },
        required: ["pattern"],
      },
    },
  ];
  const L = toolChars(tools);
  const lowerBound = Math.ceil(L / 4);
  expect(
    estimateToolsTokens(tools),
    `estimated ${estimateToolsTokens(tools)} < lower bound ${lowerBound} (L=${L} serialized chars, ceil(L/4)=${lowerBound})`
  ).toBeGreaterThanOrEqual(lowerBound);
});

test("nested object parameters count more than an empty object for the same name + description", () => {
  const withParams: ToolDeclaration[] = [
    {
      name: "t",
      description: "d",
      parameters: { type: "object", properties: { x: { type: "string", description: "y" }, z: { type: "number", minimum: 0 } } },
    },
  ];
  const emptyParams: ToolDeclaration[] = [{ name: "t", description: "d", parameters: {} }];
  expect(estimateToolsTokens(withParams)).toBeGreaterThan(estimateToolsTokens(emptyParams));
});

test("T006: string-typed parameters are counted via textLength's string branch", () => {
  // A tool whose parameters field is a pre-serialized string rather than an
  // object — textLength handles both, and the estimate must be >= the string
  // length / 4 (the string branch, not the JSON branch).
  const tools: ToolDeclaration[] = [
    { name: "s", description: "desc", parameters: "a-pre-serialized-schema-string" as unknown as Record<string, unknown> },
  ];
  const L = toolChars(tools); // uses .length for the string branch
  expect(estimateToolsTokens(tools), `estimate must be >= ceil(${L}/4) for string parameters`).toBeGreaterThanOrEqual(Math.ceil(L / 4));
});

test("T006: an empty description is counted as less than a long one", () => {
  const noDesc: ToolDeclaration[] = [{ name: "x", description: "", parameters: {} }];
  const longDesc: ToolDeclaration[] = [{ name: "x", description: "a".repeat(200), parameters: {} }];
  expect(estimateToolsTokens(noDesc)).toBeLessThan(estimateToolsTokens(longDesc));
});

// ── T002: integration tests — the reservation knob (should pass in RED state) ─
// These exercise the EXISTING compactChatMessages(..., reservedTokens) knob and
// prove the mechanism works. T003 proves model-turn.ts feeds the tools cost
// into that knob; T002 does not depend on that being present yet.

test("SC-001: reserving the tools cost makes compaction trim the transcript to fewer tokens", async () => {
  const input = heavy();
  const without = await compactChatMessages("c-tools-a", "system", input, 512, 4096);
  const withToolsReserved = await compactChatMessages("c-tools-b", "system", input, 512, 4096, 2000);
  expect(
    estimateChatTokens("system", withToolsReserved),
    "with a 2000-token tools reservation the compacted transcript must be strictly smaller"
  ).toBeLessThan(estimateChatTokens("system", without));
});

test("SC-005: EHS-0030 overflow reproduction — input fits alone; input+tools does not", async () => {
  // A realistic tools reservation (≈ the serialized cost of 30+ tools on a
  // main agent — the exact class of bug EHS-0030 captured).
  const TOOLS_RESERVATION = 2000; // tokens
  const WINDOW = 4096; // assumedContextTokens from the config
  const OUTPUT_HEADROOM = 512; // maxOutputTokens
  const fullContentBudget = WINDOW - OUTPUT_HEADROOM; // 3584 — what estimateBudget returns

  const input = medium();
  const baseEst = estimateChatTokens("system", input);
  const hardLimitNoTools = Math.floor(fullContentBudget * 0.92); // 3297

  // Precondition: this transcript alone is below the no-tools hard limit
  // (compaction does not compact it to save it), but adding the tools cost
  // pushes the total past the full content budget — the exact EHS-0030 shape.
  expect(
    baseEst,
    `precondition: medium() must be below the no-tools hard limit (${hardLimitNoTools})`
  ).toBeLessThan(hardLimitNoTools);
  expect(
    baseEst + TOOLS_RESERVATION,
    `precondition: base (${baseEst}) + tools (${TOOLS_RESERVATION}) must overflow the content budget (${fullContentBudget})`
  ).toBeGreaterThan(fullContentBudget);

  // After the fix: the tools cost is reserved before compaction, so the
  // compactor trims to a smaller budget, and the final request (transcript +
  // tools) fits in the window.
  const final = await compactChatMessages("c-sc005", "system", input, OUTPUT_HEADROOM, WINDOW, TOOLS_RESERVATION);
  const finalEst = estimateChatTokens("system", final);
  expect(
    finalEst + TOOLS_RESERVATION,
    `final (${finalEst}) + tools (${TOOLS_RESERVATION}) = ${finalEst + TOOLS_RESERVATION} must be <= ${fullContentBudget}`
  ).toBeLessThanOrEqual(fullContentBudget);
});

test("SC-002: zero-tools reservation is byte-identical to no reservation (FR-006)", async () => {
  const input = medium();
  const noReservation = await compactChatMessages("c-sc002a", "system", input, 512, 4096);
  const zeroReservation = await compactChatMessages("c-sc002b", "system", input, 512, 4096, 0);
  expect(
    JSON.stringify(zeroReservation),
    "reservedTokens=0 must produce byte-identical output to the default (no reservation)"
  ).toBe(JSON.stringify(noReservation));
});

// ── T003: structural test — model-turn.ts folds tools into reserved ───────────
// RED state: model-turn.ts does not yet call estimateToolsTokens, so this test
// fails with "does not call estimateToolsTokens".

test("T003: model-turn.ts computes estimateToolsTokens BEFORE opts.compact? and folds it into `reserved`", () => {
  const src = readFileSync(join(__dirname, "../../src/lib/assistant/model-turn.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

  // The tools estimate must be computed and fed into the budget.
  const toolsAt = src.indexOf("estimateToolsTokens(");
  expect(
    toolsAt,
    "model-turn.ts does not call estimateToolsTokens — the tools cost is still not reserved out of the budget"
  ).toBeGreaterThan(-1);

  // It must run BEFORE compaction, so it can shrink the budget compaction works to.
  const compactAt = src.indexOf("opts.compact?.(");
  expect(compactAt, "model-turn.ts no longer has the compactor call path").toBeGreaterThan(-1);
  expect(
    toolsAt,
    "estimateToolsTokens must be computed before compaction — the reservation must already be in place when compaction is told its budget"
  ).toBeLessThan(compactAt);

  // The single `reserved` const is the ONE variable that feeds both compactor
  // paths (compactionBudget({reservedTokens}) and opts.compact?.({reservedTokens})).
  // It must reference BOTH terms so that a future edit to one path cannot
  // accidentally drop the other.
  const reservedIdx = src.indexOf("const reserved");
  expect(reservedIdx, "no `const reserved` in model-turn.ts").toBeGreaterThan(-1);
  const reservedRegion = src.slice(reservedIdx, reservedIdx + 400);
  expect(
    reservedRegion,
    "reserved must include the injection estimate (renderInjections) — that term already exists"
  ).toContain("renderInjections(");
  expect(
    reservedRegion,
    "reserved must include the tools estimate (estimateToolsTokens) — the 023 fix"
  ).toContain("estimateToolsTokens(");
});
