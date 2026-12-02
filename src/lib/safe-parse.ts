// The expected "no" answers of four primitives, each caught narrowly — the
// only places these failures are turned into values.
//
// "Is this text JSON?", "is this a URL?", "is this percent-encoding?" and "can
// JSON represent this value?" have legitimate "no" answers, and a bare
// `catch { return fallback }` gives that answer for EVERY failure. Each helper below catches only the error the
// primitive throws for the expected "no" and lets everything else propagate.
// Framework-free: used by server code and browser components alike.

/** The parsed value, or `undefined` when `text` is not valid JSON. (JSON never
 *  parses to `undefined`, so the answer is unambiguous.) */
export function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/** The URL, or `null` when `value` (against `base`, if given) is not a URL. */
export function parseUrlOrNull(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch (err) {
    // An invalid URL is a TypeError ("Invalid URL").
    if (err instanceof TypeError) return null;
    throw err;
  }
}

/** The decoded text, or `null` when `text` is not valid percent-encoding
 *  (decodeURIComponent throws URIError for that, and only for that). */
export function decodeURIComponentOrNull(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch (err) {
    if (err instanceof URIError) return null;
    throw err;
  }
}

/** JSON for `value` — or `String(value)` when JSON cannot represent it (a cycle,
 *  a BigInt; both TypeErrors). A `toJSON` that throws anything else is a real
 *  failure and propagates. */
export function stringifyOrString(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value);
  } catch (err) {
    if (err instanceof TypeError) return String(value);
    throw err;
  }
}
