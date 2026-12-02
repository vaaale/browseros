// Text and data into HTML a route answers by hand (framework-free).
//
// Two contexts, one helper each, so no route writes the escaping again:
//
// - `escapeHtml` — text into element content or a quoted attribute.
// - `jsonForInlineScript` — data into an inline `<script>`. `JSON.stringify`
//   alone is NOT safe there: the HTML parser ends a script element at the first
//   `</script>` whatever JavaScript thinks of it, so a string holding
//   `</script><script>…` opens a script of the attacker's. Both OAuth callback
//   pages inlined the provider's `?error=` that way (a reflected XSS on BOS's
//   origin — tests/integrations/oauth-callback-pages.test.ts). `<`, `>` and `&`
//   are escaped so no tag or comment (`<!--`) can start or end inside the data,
//   and U+2028/U+2029 because older engines end a string literal at them. Every
//   escape is a JSON `\uXXXX` escape, so the output is still JSON and still the
//   same value.

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Text, safe as element content or inside a quoted attribute value. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

const SCRIPT_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/** `value` as a JavaScript expression safe to place inside an inline
 *  `<script>` element — and still valid JSON for the same value. */
export function jsonForInlineScript(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("jsonForInlineScript: the value has no JSON representation");
  return json.replace(/[<>&\u2028\u2029]/g, (c) => SCRIPT_ESCAPES[c]);
}
