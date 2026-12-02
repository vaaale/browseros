import { NextRequest, NextResponse } from "next/server";
import { fetchPublic, RefusedTargetError, type PublicFetchResult } from "@/lib/ssrf/fetch-public";
import { rewriteHtml, rewriteCss } from "@/lib/proxy-rewrite";
import { PROXY_PREFIX } from "@/lib/proxy-path";
import { parseUrlOrNull } from "@/lib/safe-parse";
import { sandboxedDocumentHeaders, UNTRUSTED_APP_SANDBOX } from "@/os/app-sandbox";
import {
  AUTH_SCOPE_HEADER, BROWSER_PROXY_SCOPE, PROXY_TICKET_HEADER, PROXY_TICKET_PREFIX, isProxyTicket,
} from "../../../../../bastion/src/gateway-contract.cjs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 6 * 1024 * 1024;

/** Statuses a Response may not carry a body with. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** What every answer carries, the proxy's own errors included (002-browser-app
 *  FR-008). The page is an internet page at BOS's origin, so the sandbox — the
 *  Browser frame's own tokens, no `allow-same-origin` — gives it an opaque
 *  origin however it is opened: in the Browser, in a tab of its own, from a
 *  link on another site.
 *
 *  An opaque-origin page's fetch/XHR (rerouted here by the rewrite shim), its
 *  module scripts and its web fonts are CORS requests to BOS, so the answer
 *  allows any origin to READ it — never with credentials. That opens nothing of
 *  the user's: the proxy forwards no cookie or header of theirs, reaches only
 *  public hosts (`fetchPublic`), and serves no BOS route. */
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  ...sandboxedDocumentHeaders(UNTRUSTED_APP_SANDBOX),
  "Access-Control-Allow-Origin": "*",
  "Referrer-Policy": "no-referrer",
};

/** Answer with the upstream's status — and no body where that status forbids one. */
function answer(body: string | Uint8Array<ArrayBuffer>, status: number, contentType: string): NextResponse {
  return new NextResponse(NULL_BODY_STATUSES.has(status) ? null : body, {
    status,
    headers: { "Content-Type": contentType, "Cache-Control": "no-store", ...PAGE_HEADERS },
  });
}

const failure = (message: string, status: number) => answer(message, status, "text/plain; charset=utf-8");

// Reconstruct the target from the pathname (preserving trailing slash, which
// matters for relative URL resolution) or the legacy ?url= query.
function resolveTarget(req: NextRequest): string | null {
  const url = new URL(req.url);
  if (url.pathname.length > PROXY_PREFIX.length && url.pathname.startsWith(PROXY_PREFIX)) {
    const rest = url.pathname.slice(PROXY_PREFIX.length); // e.g. "https/host/a/b/"
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const scheme = rest.slice(0, slash);
      const hostAndPath = rest.slice(slash + 1);
      if (scheme === "http" || scheme === "https") return `${scheme}://${hostAndPath}${url.search}`;
    }
  }
  return url.searchParams.get("url");
}

export async function GET(req: NextRequest) {
  const raw = resolveTarget(req);
  if (!raw) return failure("Missing url", 400);

  const target = parseUrlOrNull(raw);
  if (!target) return failure("Invalid url", 400);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return failure("Only http/https is supported", 400);
  }

  // Every hop's name AND resolved addresses are checked, and the connection
  // goes to the checked address (FR-040, FR-041): `fetchPublic` is the one
  // guard, shared with the agent's web_fetch.
  let fetched: PublicFetchResult;
  try {
    fetched = await fetchPublic(target, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) BrowserOS/0.1 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      },
    });
  } catch (err) {
    if (err instanceof RefusedTargetError) {
      return failure(`This host is blocked by the browser proxy: ${err.message}`, 403);
    }
    return failure(`Failed to fetch: ${(err as Error).message}`, 502);
  }
  const { response: upstream, url: finalUrl } = fetched;
  // The upstream's own status (FR-039): a page that is not found or failed
  // must read as such, not as a 200 with an error page in it.
  const status = upstream.status;

  const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
  const ticket = req.headers.get(AUTH_SCOPE_HEADER) === BROWSER_PROXY_SCOPE && req.headers.get(PROXY_TICKET_HEADER);
  const prefix = ticket && isProxyTicket(ticket) ? `${PROXY_TICKET_PREFIX}${ticket}/` : PROXY_PREFIX;

  if (contentType.includes("text/html")) {
    let html = await upstream.text();
    if (html.length > MAX_BYTES) html = html.slice(0, MAX_BYTES);
    return answer(rewriteHtml(html, finalUrl, prefix), status, "text/html; charset=utf-8");
  }

  if (contentType.includes("text/css")) {
    const css = await upstream.text();
    return answer(rewriteCss(css, finalUrl, prefix), status, "text/css; charset=utf-8");
  }

  return answer(new Uint8Array(await upstream.arrayBuffer()), status, contentType);
}
