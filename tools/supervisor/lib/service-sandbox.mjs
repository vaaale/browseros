// What every answer of a service's own HTTP traffic (/__supervisor/services/<id>/…)
// carries. That path is on BOS's one public origin, and a service serves what it
// serves — the marketplace's WebDAV mount serves every VFS file with its type, a
// `.html` as text/html — so without this a link to one ran it AS BOS. The
// sandbox gives such a page an opaque origin; nosniff keeps its type honest. A
// service's clients (a WebDAV mount, an app's fetch(), the broker's
// services.call) read bytes and ignore both.
//
// The tokens are src/os/app-sandbox.ts's UNTRUSTED_APP_SANDBOX — the Supervisor
// cannot import TypeScript, so tests/supervisor/service-sandbox-tokens.test.ts
// holds this copy equal to `sandboxedDocumentHeaders(UNTRUSTED_APP_SANDBOX)`.
export const SERVICE_ANSWER_HEADERS = Object.freeze({
  "content-security-policy": "sandbox allow-scripts allow-forms allow-popups",
  "x-content-type-options": "nosniff",
});

/** `upstream`'s headers with the service sandbox added. A CSP the service sent
 *  itself is kept beside it — both policies apply, so it can only narrow. */
export function sandboxServiceHeaders(upstream) {
  const out = { ...upstream, "x-content-type-options": SERVICE_ANSWER_HEADERS["x-content-type-options"] };
  const own = upstream["content-security-policy"];
  const ours = SERVICE_ANSWER_HEADERS["content-security-policy"];
  out["content-security-policy"] = own === undefined ? ours : [...(Array.isArray(own) ? own : [own]), ours];
  return out;
}
