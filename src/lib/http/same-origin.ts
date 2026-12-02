// Framework-free: takes the standard Fetch `Request` (a NextRequest is one).

/** Did this request come from BOS's own origin — or from no browser at all?
 *
 *  Browsers send `Sec-Fetch-Site` on every request. `same-origin` is BOS's own
 *  pages; `none` is a user-initiated navigation (the address bar, a bookmark).
 *  An absent header is a server-side caller (curl, a test, BOS calling itself)
 *  and passes too. `same-site` and `cross-site` are another origin, an opaque-
 *  origin iframe included — refused. That is what makes a no-CORS "simple"
 *  request from another site, which reaches the handler even though its
 *  response is unreadable, unable to trigger a route that changes state.
 *
 *  THE same-origin guard (057 fact 10). Every state-changing /api request
 *  passes through it once, in src/proxy.ts — a route never repeats it. A route
 *  that must also refuse a cross-site READ (a stream for BOS's own pages, a
 *  plugin route) asks it itself; none reads the header. */
export function isSameOriginRequest(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (!site) return true;
  return site === "same-origin" || site === "none";
}
