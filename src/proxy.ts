import { NextResponse, type NextRequest } from "next/server";
import { isSameOriginRequest } from "@/lib/http/same-origin";

// BOS's one Next proxy (Next 16's name for middleware; Node runtime). There is
// exactly one: Next reads `src/proxy.ts` or a root `proxy.ts`, and one silently
// wins over the other — never add a second (design-heuristics, "There is
// exactly ONE instrumentation file" — the same trap).
//
// It holds THE cross-site write guard. A page on another origin — any web page,
// or an installed app in its opaque-origin sandbox — can send a no-CORS
// "simple" request (`text/plain`, no preflight). Its response is unreadable,
// but the route handler RUNS, so without this every state-changing route was
// one `fetch(..., { mode: "no-cors" })` away from any page: another app's
// storage, a VFS write or delete, an assistant run, a marketplace install.
// Behind Bastion the session cookie is not sent cross-site; a BOS without
// Bastion has no such cookie to withhold.
//
// Who passes is `isSameOriginRequest` — one policy: BOS's own pages, a
// user-initiated navigation, and callers that are not a browser (no
// Sec-Fetch-Site: the Supervisor, Bastion's headless clients, webhooks, curl).
// Reads (GET/HEAD/OPTIONS) are not this guard's: the browser keeps their
// response from the other origin. A route that must refuse a cross-site READ
// (a stream an opaque app must not tail) still asks `isSameOriginRequest`
// itself.

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export function proxy(req: NextRequest): NextResponse {
  if (READS.has(req.method) || isSameOriginRequest(req)) return NextResponse.next();
  return NextResponse.json(
    { error: `${req.method} ${req.nextUrl.pathname} refused: a request from another origin cannot change BOS's state` },
    { status: 403 },
  );
}

export const config = {
  // The proxy runs ONLY for requests the guard above would refuse — an /api
  // request whose Sec-Fetch-Site is present and is neither `same-origin` nor
  // `none`. Not a second policy but a pre-filter Next needs: Next buffers the
  // body of every request its proxy runs for and TRUNCATES it at 10 MB
  // (`proxyClientMaxBodySize`), so a proxy that ran for BOS's own uploads would
  // silently cut them short. The value is a regex Next anchors (`^…$`). The
  // whole object must be PLAIN literals — Turbopack reads it statically and
  // refuses even an `as const` in it, failing every /api request with a 500.
  // tests/http/cross-site-writes.test.ts
  // holds it to `isSameOriginRequest` value by value, and to every route.
  matcher: [
    {
      source: "/api/:path*",
      has: [{ type: "header", key: "sec-fetch-site", value: "(?!same-origin$|none$).*" }],
    },
  ],
};
