// THE URL-confinement rule for the app broker (057 M1, ADR-11) — framework-free.
//
// The broker performs an app's calls in the trusted PARENT frame, on BOS's own
// origin, so any URL an app can steer it to is BOS calling itself and passes
// every same-origin guard. Every broker call that builds a URL from an app's
// input — `plugin:call` (the app's own plugin) and `services:call` (its own
// service) — goes through here. The decision is made on the RESOLVED URL, the
// one the browser will fetch: a check on the raw text cannot see `%2e%2e`,
// which WHATWG URL parsing treats as `..` (so does `.%2e` and `%2E.`).

import { decodeURIComponentOrNull } from "@/lib/safe-parse";

/** The URL a broker call may fetch: `base` + the app's relative `path`, never
 *  outside `base`. Each segment is decoded and re-encoded, so it means exactly
 *  one path segment; refuses — naming the path — anything else. */
export function confineUrl(base: string, path: string, query?: Record<string, string>): URL {
  const refuse = (why: string): never => {
    throw new Error(`the path "${path}" would reach outside its target (${why})`);
  };
  const target = new URL(base);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//")) refuse("it is absolute; a broker call takes a path relative to its target");
  if (/[\\?#\u0000-\u001f\u007f]/.test(path)) refuse("it holds a backslash, '?', '#' or a control character; pass a query as `query`");
  const segments = path.replace(/^\/+/, "").split("/").map((segment) => {
    const decoded = decodeURIComponentOrNull(segment);
    if (decoded === null) return refuse(`"${segment}" is not valid percent-encoding`);
    if (decoded === "." || decoded === ".." || /[/\\\u0000-\u001f\u007f]/.test(decoded)) {
      return refuse(`"${segment}" is not a plain path segment`);
    }
    return encodeURIComponent(decoded);
  });
  const url = new URL(segments.join("/"), target);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  if (url.origin !== target.origin || !url.pathname.startsWith(target.pathname)) refuse("it resolves outside its target");
  return url;
}
