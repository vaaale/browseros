import { test, expect } from "@playwright/test";
import { mcpAppsFor, outputBodyMode, detectOutputMode } from "../../src/components/agent/v2/ToolCardSummary";
import type { ToolCardData } from "../../src/components/agent/v2/ToolCallCard";
import type { McpUiPayload } from "../../src/lib/mcp/ui";

// An MCP app belongs to the assistant's MESSAGE, rendered inline in the main
// output exactly like an image attachment — not to the tool-call chain.
//
// REPRODUCTION, first pass: the app frame was rendered from OutputSection, which
// lives inside the card's collapsible region and renders `{open && children}`.
// Every collapse flag defaults to closed (`DEFAULTS = { header: false, input:
// false, output: false }`, ToolCardSectionState.ts) so the frame was never
// MOUNTED, its effects never ran, and `GET /api/mcp/ui` was never issued. The
// deployed conversation held a perfectly correct
//
//     MCP-UI{"resource":{"server":"incsdents-mcp","uri":"ui://police-incidents/…"}…}
//
// while the MCP server's console showed no `resources/read` at all.
//
// Moving it to card level fixed the mounting but kept it in the wrong place: an
// app is the ANSWER — a dashboard the user asked for — not a detail of a tool
// call. It renders in the message body, above the (collapsed) tool chain.
//
// This file pins WHICH SURFACE owns an app. That the element is in the DOM is a
// rendered-DOM fact and belongs to the browser suite.
//
//     npm run test:unit -- tests/components/mcp-app-placement.test.ts

const APP_RESULT = {
  resource: { server: "demo", uri: "ui://demo/board.html" },
  text: "10 incidents, 7 still active.",
  structured: { count: 10 },
  tool: "get-police-incidents",
};
const INLINE_APP = { html: "<h1>inline</h1>", text: "summary" };
const PLAIN_JSON = `{"rows":[{"id":"1"}]}`;

function card(callId: string, result?: string | McpUiPayload, status: ToolCardData["status"] = "done"): ToolCardData {
  return {
    callId, name: "mcp_tool_call", args: "{}", status,
    ...(typeof result === "string" ? { result } : result ? { result: result.text, mcpUi: result } : {}),
  };
}

test.describe("an MCP app belongs to the message, not the tool card", () => {
  test("the message's app is collected from its tool calls", () => {
    const apps = mcpAppsFor([card("a", PLAIN_JSON), card("b", APP_RESULT)]);
    expect(apps).toHaveLength(1);
    expect(apps[0].callId).toBe("b");
    expect(apps[0].ui.resource).toEqual({ server: "demo", uri: "ui://demo/board.html" });
  });

  test("an inline mcp-ui result is collected too — same surface, same reasons", () => {
    expect(mcpAppsFor([card("a", INLINE_APP)])[0].ui.html).toBe("<h1>inline</h1>");
  });

  test("several apps in one turn are kept in call order", () => {
    const apps = mcpAppsFor([card("a", APP_RESULT), card("b", PLAIN_JSON), card("c", INLINE_APP)]);
    expect(apps.map((a) => a.callId)).toEqual(["a", "c"]);
  });

  test("a turn with no app yields nothing to render", () => {
    expect(mcpAppsFor([card("a", PLAIN_JSON), card("b")])).toEqual([]);
    expect(mcpAppsFor([])).toEqual([]);
  });

  test("ordinary tool output stays text even when it resembles an app", () => {
    const result = `MCP-UI{"html":"<p>Example document</p>"}`;
    const fileRead = { ...card("file", result), name: "file_read" };
    expect(mcpAppsFor([fileRead, card("mcp", result)])).toEqual([]);
    expect(outputBodyMode(result)).toBe("markdown");
  });

  test("a still-running call contributes no app", () => {
    // The result arrives with the terminal event; framing a half-finished call
    // would mount an app against a payload that does not exist yet.
    expect(mcpAppsFor([card("a", undefined, "running")])).toEqual([]);
  });

  test("a cancelled call that never produced a result contributes no app", () => {
    expect(mcpAppsFor([card("a", undefined, "cancelled")])).toEqual([]);
  });

  test("the Output section shows the summary TEXT, never a frame", () => {
    // The card is the TRACE of the call. Rendering the app there as well would
    // put two live App instances on one window: two `ui/initialize` handshakes
    // with independent JSON-RPC id counters.
    expect(outputBodyMode(APP_RESULT.text, APP_RESULT)).toBe("app-summary");
    expect(outputBodyMode(INLINE_APP.text, INLINE_APP)).toBe("app-summary");
  });

  test("every other output mode is unchanged", () => {
    expect(outputBodyMode(PLAIN_JSON)).toBe("json");
    expect(outputBodyMode("just prose")).toBe("markdown");
    expect(detectOutputMode(APP_RESULT.text, APP_RESULT)).toBe("mcp-ui");
  });
});
