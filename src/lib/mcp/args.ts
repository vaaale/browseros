// Parse the `args` a model passes to mcp_tool_call (014-mcp-tool-gateway).
//
// The arguments MUST travel as a JSON STRING at the CopilotKit layer, not an object
// parameter: CopilotKit converts an `object`-typed action parameter that has no
// declared sub-properties into a closed JSON schema ({ type: "object" } with no
// properties / additionalProperties), so the model's keys get stripped to `{}`
// before the call is made. A string passes through untouched; we parse it here and
// send the resulting object as `arguments` to the backend proxy. The backend proxy
// (gateway.ts) then validates and forwards the object unchanged to the MCP server.
// Pure (no deps) so it's unit-testable and usable from the client action handler.
export function parseToolArgs(raw: unknown): { args?: Record<string, unknown>; error?: string } {
  if (raw == null || raw === "") return { args: {} };
  // Defensive: if some path already handed us an object, use it as-is.
  if (typeof raw === "object" && !Array.isArray(raw)) return { args: raw as Record<string, unknown> };
  if (typeof raw !== "string") return { error: `args must be a JSON object string; got ${typeof raw}.` };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // Name the cause and the remedy. `args` is ONE hand-escaped JSON string,
    // which is exactly the shape that breaks on a large, quote-heavy payload —
    // and the error is returned before any MCP round-trip, so there is no other
    // signal telling the caller what went wrong. Without this, a model guesses
    // (EHS-0060 blamed unicode, retried in ASCII, failed identically, and only
    // succeeded on the third try by splitting the payload).
    return {
      error:
        `args is not valid JSON: ${raw} (${err.message})` +
        " — `args` is a single hand-escaped JSON object string, which is fragile for large or quote-heavy payloads." +
        " Split the argument set across several smaller mcp_tool_call invocations (or shorten one long value), then re-call.",
    };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) return { args: value as Record<string, unknown> };
  return { error: `args must be a JSON object, got: ${raw}` };
}
