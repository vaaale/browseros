// A failed HTTP response, as a message a person can act on: the server's own
// `error` when it sent one, else the body, else the status. Framework-free —
// the browser's clients use it to surface failures with their cause.

import { parseJsonOrUndefined } from "@/lib/safe-parse";

export async function responseError(res: Response): Promise<string> {
  const body = await res.text();
  // A web page — Next's 404 for a route that does not exist, a proxy's error
  // page — is not a message; pasted whole, it fills the banner meant to show one.
  if (res.headers.get("content-type")?.includes("text/html")) {
    return `HTTP ${res.status} (the server answered with a web page, not an API response)`;
  }
  const parsed = parseJsonOrUndefined(body) as { error?: unknown } | undefined;
  if (typeof parsed?.error === "string") return parsed.error;
  return body.trim() || `HTTP ${res.status}`;
}
