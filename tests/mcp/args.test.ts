import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { parseToolArgs } from "../../src/lib/mcp/args";
import { mcpTools } from "../../src/lib/assistant/tools/server/mcp";
import type { ToolContext } from "../../src/lib/assistant/tools";

// `mcp_tool_call` must tell the agent HOW to recover from an unparseable
// `args` string (EHS-0060, spec 050-mcp-args-fragility).
//
// REPRODUCTION, before the fix: `parseToolArgs` (src/lib/mcp/args.ts:20)
// returned a bare
//
//     return { error: `args is not valid JSON: ${raw}` };
//
// with no cause and no remedy. In production (comfy-mcp.set_workflow_slot) the
// model hand-escaped a ~5 KB, 9-override payload containing a ~1,500-character
// image prompt with embedded double quotes; JSON.parse threw, the tool returned
// that bare string BEFORE any MCP round-trip, and the model mis-attributed the
// fault to unicode em-dashes. It retried in pure ASCII (failed identically) and
// only succeeded on the third attempt by splitting the payload across two
// modest calls — two wasted retries and a repeated-failure self-heal trigger,
// purely because the error named no cause and no remedy.
//
// Run: npm run test:unit -- tests/mcp/args.test.ts

/** The shape that actually broke: large, quote-heavy, and truncated mid-string. */
const TRUNCATED_LARGE_PAYLOAD = `{"workflow":"txt2img","overrides":{"prompt":"a ${'"quoted" '.repeat(120)}scene`;

test("invalid-JSON args keeps the raw echo AND tells the agent to split across calls", () => {
  const { args, error } = parseToolArgs(TRUNCATED_LARGE_PAYLOAD);

  expect(args).toBeUndefined();
  expect(error).toBeTruthy();
  const message = String(error);

  // (a) the existing signal survives
  expect(message).toContain("args is not valid JSON");
  // (c) the raw input is still echoed — it is the diagnostic
  expect(message).toContain(TRUNCATED_LARGE_PAYLOAD);
  // (b) the actionable remedy: one hand-escaped string, split it across calls
  expect(message.toLowerCase()).toContain("split");
  expect(message).toContain("mcp_tool_call");
  expect(message.toLowerCase()).toMatch(/hand-escaped|single .*string/);
});

test("the recovery hint is short — a sentence or two, not a paragraph", () => {
  const raw = "{oops";
  const message = String(parseToolArgs(raw).error);
  const hint = message.slice(message.indexOf(raw) + raw.length);
  expect(hint.length).toBeGreaterThan(40);
  expect(hint.length).toBeLessThan(400);
});

test("a valid JSON object string parses to the object (unchanged)", () => {
  expect(parseToolArgs('{"project_id":41,"title":"Fix login bug"}')).toEqual({
    args: { project_id: 41, title: "Fix login bug" },
  });
  // Large but VALID stays valid — the fix introduces no size cap (NFR-002).
  const big = JSON.stringify({ prompt: "x".repeat(200_000) });
  expect(parseToolArgs(big).args).toEqual({ prompt: "x".repeat(200_000) });
});

test("empty, \"\" and null yield an empty argument object (unchanged)", () => {
  expect(parseToolArgs("")).toEqual({ args: {} });
  expect(parseToolArgs(null)).toEqual({ args: {} });
  expect(parseToolArgs(undefined)).toEqual({ args: {} });
});

test("an object handed in directly is used as-is (unchanged)", () => {
  expect(parseToolArgs({ a: 1 })).toEqual({ args: { a: 1 } });
});

test("an array JSON string reports the must-be-an-object error (unchanged)", () => {
  expect(parseToolArgs("[1,2]")).toEqual({ error: "args must be a JSON object, got: [1,2]" });
  // A bare literal parses but is not an object.
  expect(parseToolArgs("42")).toEqual({ error: "args must be a JSON object, got: 42" });
  expect(parseToolArgs("null")).toEqual({ error: "args must be a JSON object, got: null" });
});

test("a non-string, non-object value reports the must-be-a-string error (unchanged)", () => {
  expect(parseToolArgs(42)).toEqual({ error: "args must be a JSON object string; got number." });
  expect(parseToolArgs(true)).toEqual({ error: "args must be a JSON object string; got boolean." });
  // An ARRAY is an object typeof-wise, so it falls through to the string check.
  expect(parseToolArgs([1, 2])).toEqual({ error: "args must be a JSON object string; got object." });
});

test("the mcp_tool_call `args` parameter warns about size and names the split remedy", () => {
  const tool = mcpTools().mcp_tool_call;
  const properties = (tool.parameters as { properties: Record<string, { description: string; type: string }> })
    .properties;
  const description = properties.args.description;

  // The parameter stays a STRING — the whole reason the payload is hand-escaped.
  expect(properties.args.type).toBe("string");
  // The existing contract is preserved (SC-002).
  expect(description).toContain("JSON object string matching the tool's input schema");
  expect(description).toContain('{"project_id":41,"title":"Fix login bug"}');
  expect(description).toContain("Use '{}' if the tool takes none.");
  // …and now carries the proactive size/complexity guidance.
  expect(description.toLowerCase()).toContain("split");
  expect(description).toContain("mcp_tool_call");
  expect(description.toLowerCase()).toMatch(/large or complex/);

  // Schema shape is otherwise untouched (NFR-003).
  expect(Object.keys(properties).sort()).toEqual(["args", "server", "tool"]);
  expect((tool.parameters as { required: string[] }).required).toEqual(["server", "tool"]);
});

// The product path, not just the helper (AGENTS.md §1.1): the agent receives the
// hint through mcp_tool_call's own return value. This also pins WHERE the failure
// happens — before any MCP round-trip, which is why there is no other signal.
test("mcp_tool_call returns the hint to the model before contacting the server", async () => {
  const tool = mcpTools().mcp_tool_call;
  const out = await tool.execute!(
    // A server/tool that does not exist: if the early return ever regressed, the
    // gateway would be reached and the error would name the server, not the args.
    { server: "no-such-server", tool: "no-such-tool", args: TRUNCATED_LARGE_PAYLOAD },
    { agentId: "fixture-agent" } as unknown as ToolContext,
  );
  const text = typeof out === "string" ? out : out.text;

  expect(text.startsWith("Error: args is not valid JSON:")).toBe(true);
  expect(text.toLowerCase()).toContain("split");
  expect(text).toContain("mcp_tool_call");
  expect(text).not.toContain("no-such-server");
});
