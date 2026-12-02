import { parseUrlOrNull } from "@/lib/safe-parse";
import { PROXY_PREFIX } from "../../bastion/src/gateway-contract.cjs";
// Path-based proxy URL scheme so a proxied page's RELATIVE URLs (including ES
// module imports the browser resolves itself) map back to the proxy correctly.
// A real URL https://host/a/b.js becomes /api/proxy/https/host/a/b.js, so the
// browser resolving "./c.js" yields /api/proxy/https/host/a/c.js. No "//" is used
// (scheme is its own segment) to avoid path normalization collapsing it.

export { PROXY_PREFIX };

export function toProxyPath(absUrl: string, prefix = PROXY_PREFIX): string {
  const u = parseUrlOrNull(absUrl);
  return u ? `${prefix}${u.protocol.replace(":", "")}/${u.host}${u.pathname}${u.search}` : absUrl;
}

/** Reconstruct the real target URL from proxy path segments + query string. */
export function fromProxySegments(segments: string[] | undefined, search: string): string | null {
  if (!segments || segments.length < 2) return null;
  const scheme = segments[0];
  if (scheme !== "http" && scheme !== "https") return null;
  return `${scheme}://${segments.slice(1).join("/")}${search || ""}`;
}
