import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/lib/logging";
import { parseUrlOrNull } from "@/lib/safe-parse";
import { isSameOriginRequest } from "@/lib/http/same-origin";
import { fetchPublic, RefusedTargetError } from "@/lib/ssrf/fetch-public";
import { INERT_CONTENT_HEADERS } from "@/os/app-sandbox";

export const dynamic = "force-dynamic";

// Re-serves EXTERNAL media (an absolute http(s) URL that is not this page's
// origin) so the `<img>`/`<video>` the html-viewer renders is same-origin — the
// only way an `http://` LAN endpoint (a ComfyUI box, an NVR) plays inside a BOS
// page served over HTTPS, which the browser would otherwise kill as mixed
// content before the element ever fires a request. `Range` is forwarded and the
// `206` relayed so seeking a large video still works. Same-origin targets
// (/api/fs/raw) and data: URIs never reach here — the handler only rewrites what
// `needsProxy()` in src/lib/apps/media.ts flags (see 'web-view-media' FR-010).
//
// Deliberately NOT the Browser app's proxy (/api/proxy): that one rewrites HTML,
// caps the body at 6 MiB, and applies the `fetchPublic` SSRF guard — which
// blocks RFC-1918 and *.local hosts, i.e. exactly the LAN media servers this
// route exists to reach (SC-006).

// How long the upstream gets to produce RESPONSE HEADERS. Deliberately not a
// whole-request deadline (which is all AbortSignal.timeout can express): a large
// video legitimately takes minutes to stream, and aborting mid-play is the
// failure this route exists to prevent. The timer is cleared the moment `fetch`
// resolves — i.e. when the headers land, before the body is read.
const HEADERS_TIMEOUT_MS = 15_000;

// What it answers, and to whom (003-web-view FR-017). The bytes are served AT
// BOS'S ORIGIN, so an upstream's HTML or SVG relayed as such was a page running
// as BOS for anyone who followed a link to it; only what a media element plays
// is relayed (SVG is a document that runs script, so it is not "an image"
// here), always inert — `default-src 'none'; sandbox` + nosniff, which an
// <img>/<video> ignores and a navigation obeys. And only BOS's own pages may ask:
// a cross-site <img> on any web page made a BOS without the Bastion fetch any
// LAN URL it named. Web View's elements are BOS's own page's (same-origin).
const MEDIA_TYPE = /^(image|video|audio)\//i;
const SVG_TYPE = /^image\/svg\+xml\b/i;

const isRelayedMedia = (type: string) => MEDIA_TYPE.test(type) && !SVG_TYPE.test(type);

/** Every answer of this route is inert, its JSON errors included. */
function refuse(error: string, status: number): NextResponse {
  return NextResponse.json({ error }, { status, headers: INERT_CONTENT_HEADERS });
}

/** Release the upstream's connection. A failure to do so does not change the
 *  answer — the caller already has one — so it is logged. */
async function release(upstream: Response, url: string): Promise<void> {
  await upstream.body?.cancel().catch((err: unknown) =>
    logger().warn("media-proxy", "could not release the upstream body", { url, error: (err as Error).message }),
  );
}

export async function GET(req: NextRequest) {
  if (!isSameOriginRequest(req)) {
    return refuse("The media proxy answers BOS's own pages only", 403);
  }
  const { searchParams } = new URL(req.url);
  // `URLSearchParams` already percent-decodes once, and that single decode IS
  // the inverse of the client's `encodeURIComponent(target)`. Do NOT decode
  // again: a target carrying a legitimate escape (…/view?filename=clip%20(1).mp4)
  // would collapse into a malformed upstream URL.
  const src = searchParams.get("src");
  if (!src) return refuse("Missing src", 400);

  const target = parseUrlOrNull(src);
  if (!target) return refuse(`Not an absolute URL: ${src}`, 400);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return refuse(`Unsupported scheme: ${target.protocol}`, 400);
  }

  // Chat sees model-authored URLs and loads them automatically. It cannot use
  // Web View's explicitly LAN-capable fetch, even on a redirected request.
  const chat = searchParams.get("scope") === "chat";
  if (chat && (target.username || target.password)) return refuse("Image URLs cannot contain credentials", 400);
  const range = chat ? null : req.headers.get("range");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), HEADERS_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = chat ? (await fetchPublic(target, {
      headers: { Accept: "image/*" },
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(HEADERS_TIMEOUT_MS)]),
    })).response : await fetch(target, {
      headers: range ? { Range: range } : {},
      signal: abort.signal,
      redirect: "follow",
    });
  } catch (err) {
    if (err instanceof RefusedTargetError) return refuse("Chat images must be hosted on public HTTP(S) servers", 403);
    // DNS failure, connection refused, TLS error, or the headers timeout above.
    // A 502 (rather than a silent empty 200) is what makes the media element's
    // onError fire and the viewer's "Could not load" card appear — FR-011.
    return refuse(`Could not reach ${target.href}: ${(err as Error).message}`, 502);
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    // The upstream's status is the error the viewer needs.
    await release(upstream, target.href);
    return refuse(`Upstream returned HTTP ${upstream.status} for ${target.href}`, 502);
  }

  const type = upstream.headers.get("content-type");
  if (!type || !isRelayedMedia(type) || (chat && !/^image\//i.test(type))) {
    await release(upstream, target.href);
    const why = type ? `${type} is not a permitted ${chat ? "chat image" : "media type (image, video or audio)"}`
      : "the upstream named no Content-Type";
    return refuse(`Not relayed: ${why} (${target.href})`, 415);
  }

  // Relay only what the media element needs, verbatim. No CORS headers: the
  // response is same-origin to the BOS page by construction.
  const headers = new Headers({ "Cache-Control": "no-store", ...INERT_CONTENT_HEADERS, "Content-Type": type });
  const length = upstream.headers.get("content-length");
  if (length) headers.set("Content-Length", length);
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) headers.set("Accept-Ranges", acceptRanges);
  if (upstream.status === 206) {
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("Content-Range", contentRange);
  }

  // `fetch` already hands back a Web ReadableStream, so the bytes pass straight
  // through — nothing buffers the file in memory (NFR-002), which is the whole
  // point for a multi-hundred-MB video.
  return new NextResponse(upstream.body, { status: upstream.status, headers });
}
