// Framework-free: read by the frames BOS draws (IframeApp.tsx, the Browser, Web
// View) and by the routes that serve what those frames show — one list of
// tokens per kind of content, so a frame's sandbox and the page's own can never
// disagree.
//
// Everything BOS serves at its OWN origin but did not write — a third-party
// item's page, an internet page through the Browser's proxy, a file from the
// user's VFS, media relayed from another host — is sandboxed by the SERVER, with
// `Content-Security-Policy: sandbox …`, not only by the frame around it: a link,
// a typed URL or a new tab opens it with no frame at all, and then the header is
// the only thing that keeps it off BOS's origin.

/** The sandbox a third-party (`marketplace`-origin) item's page runs in. No
 *  `allow-same-origin`: the page gets an opaque origin of its own and cannot
 *  reach BOS's (028). An internet page in the Browser app gets the same
 *  (002-browser-app FR-008). */
export const UNTRUSTED_APP_SANDBOX = "allow-scripts allow-forms allow-popups";

/** The user's own items keep BOS's origin (and every /api route). */
export const TRUSTED_APP_SANDBOX = `${UNTRUSTED_APP_SANDBOX} allow-same-origin`;

/** A document from the user's files — Web View's frame (003-web-view FR-011)
 *  and the raw-file routes that serve it: scripts, and nothing else. */
export const FILE_DOCUMENT_SANDBOX = "allow-scripts";

/** The headers that make a response a sandboxed document with `tokens`,
 *  however it is opened, and keep its declared type from being second-guessed
 *  (a "text/plain" a browser sniffs as HTML would run outside the sandbox's
 *  reason to exist). */
export function sandboxedDocumentHeaders(tokens: string): Record<string, string> {
  return { "Content-Security-Policy": `sandbox ${tokens}`, "X-Content-Type-Options": "nosniff" };
}

/** Bytes that must never act as a document at all — media relayed from another
 *  host, a documentation asset an item shipped: no script, no subresource, an
 *  opaque origin. An `<img>`/`<video>` ignores a subresource's CSP, so the
 *  element still shows it. */
export const INERT_CONTENT_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
};

/** The headers every response serving an item's page or files carries. A
 *  third-party item's page is sandboxed by the SERVER too, so it is sandboxed
 *  however it is opened — a new tab, a typed URL, a frame without a `sandbox`
 *  attribute — not only inside BOS's window. `null`: not an installed item
 *  (BOS's own). */
export function itemPageHeaders(origin: "local" | "marketplace" | null): Record<string, string> {
  return origin === "marketplace" ? { "Content-Security-Policy": `sandbox ${UNTRUSTED_APP_SANDBOX}` } : {};
}
