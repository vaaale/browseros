// 086 ADR-4: the value of a `map` config field — a keyed list of text values
// (Settings → Associations holds `{ ".md": "agentic-text-editor", … }`). One
// function for both callers: the Settings route is sent a JSON object, the
// assistant's `config_set` a JSON string of one. Replace semantics, like every
// field: what is sent is the whole map (`config_list` shows the current one, so
// the assistant edits what it read).

const refuse = (key: string): never => {
  throw new Error(`${key} must be a JSON object whose values are text, e.g. {"a": "b"}`);
};

export function coerceMapField(key: string, value: unknown): Record<string, string> {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch (err) {
      // The one expected answer: the text is not JSON, so it is not a map.
      if (err instanceof SyntaxError) return refuse(key);
      throw err;
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return refuse(key);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string") return refuse(key);
    out[k] = val;
  }
  return out;
}
