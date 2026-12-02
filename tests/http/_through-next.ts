// A request served the way Next serves it: through BOS's proxy (src/proxy.ts —
// Next 16's name for middleware) when its matcher matches, then — only if the
// proxy let it through — the route handler.
//
// The matcher is judged by Next's own matcher code (`unstable_doesMiddlewareMatch`),
// not re-implemented here: whether the proxy RUNS for a request is half of the
// contract, and a test that always called the proxy would pass with a matcher
// that never matches. Next's matcher runs in a child process
// (tests/http/_next-matcher.cjs says why: loading it patches the worker's
// console for good, and breaks later test files in the same worker).
//
// No src/proxy.ts is exactly Next's "no proxy": every request reaches its route.

import { execFileSync } from "child_process";
import { existsSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";

export const PROXY_FILE = path.resolve(__dirname, "../../src/proxy.ts");
const MATCHER_SCRIPT = path.resolve(__dirname, "_next-matcher.cjs");

type ProxyModule = {
  proxy: (req: NextRequest) => Response | Promise<Response>;
  config?: { matcher?: unknown };
};

type MatchQuery = { url: string; headers: Record<string, string> };

/** BOS's proxy module, or null when there is none. */
export async function loadProxy(): Promise<ProxyModule | null> {
  if (!existsSync(PROXY_FILE)) return null;
  return (await import("../../src/proxy")) as unknown as ProxyModule;
}

/** Next's answer, for each query, to "does the proxy run for this request?". */
export async function proxyRunsForEach(queries: MatchQuery[]): Promise<boolean[]> {
  const mod = await loadProxy();
  if (!mod) return queries.map(() => false);
  // No matcher: Next runs the proxy for every request.
  if (mod.config?.matcher === undefined) return queries.map(() => true);
  const out = execFileSync(process.execPath, [MATCHER_SCRIPT], {
    input: JSON.stringify({ matcher: mod.config.matcher, queries }),
    encoding: "utf8",
  });
  return JSON.parse(out) as boolean[];
}

/** Does Next run the proxy for this request? */
export async function proxyRunsFor(url: string, headers: Record<string, string> = {}): Promise<boolean> {
  return (await proxyRunsForEach([{ url, headers }]))[0];
}

/** Serve `req` as Next would: the proxy (when it matches), then `handler`. */
export async function throughNext(req: NextRequest, handler: (req: NextRequest) => Promise<Response>): Promise<Response> {
  const mod = await loadProxy();
  if (mod && (await proxyRunsFor(req.url, Object.fromEntries(req.headers.entries())))) {
    const res = await mod.proxy(req);
    // NextResponse.next() — "continue to the route" — is marked by this header.
    if (res.headers.get("x-middleware-next") !== "1") return res;
  }
  return handler(req);
}
