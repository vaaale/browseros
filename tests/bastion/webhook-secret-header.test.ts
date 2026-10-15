// Reproduction: GitLab webhook deliveries returned 401 from a Bastion-fronted
// deployment even with a freshly rotated, verbatim-pasted `X-Gitlab-Token` —
// in a preview AND in the base, which is the tell that it is the gateway and
// not the branch.
//
// A delivery carries no cookie and no Authorization header. bastion/src/
// proxy.ts's middleware therefore falls through to `parseWebhookSecret`, and
// that only recognised Telegram's header:
//
//     const WEBHOOK_SECRET_HEADERS = ["x-telegram-bot-api-secret-token"] as const;
//
// so a GitLab delivery parsed to `null` and landed in the credential-less
// branch, which answers
//
//     res.setHeader("WWW-Authenticate", 'Basic realm="BrowserOS"');
//     res.status(401).end();
//
// — an empty-bodied 401 with a Basic challenge no webhook provider can answer,
// emitted BEFORE the request ever reached the receiver route (whose own 401
// would have carried `{ error: { code: "unauthorized" } }`). The body shape is
// how you tell the two 401s apart in a live report.
//
// GitLab's scheme echoes the configured secret verbatim rather than signing
// it, so the raw secret IS on the wire and hashes for routing exactly like
// Telegram's — nothing about the credentials-index mechanism needed to change,
// only the list of headers it is fed from.
//
// The gateway-level assertions live in proxy-webhook-secret-routing.test.ts;
// they need bastion's own deps (http-proxy-middleware, express, dockerode),
// which a plain BOS checkout deliberately does not install. This file covers
// the half that actually regressed — the provider list — through a module with
// no dependencies at all, so it runs everywhere.
//
// Run: npm run test:unit -- tests/bastion/webhook-secret-header.test.ts

import { test, expect } from "@playwright/test";
import type { IncomingMessage } from "http";
import { parseWebhookSecret, WEBHOOK_SECRET_HEADERS } from "../../bastion/src/webhook-secret-header";

/** A webhook delivery: only the provider's header, nothing else. */
function req(headers: Record<string, string>): Pick<IncomingMessage, "headers"> {
  return { headers } as Pick<IncomingMessage, "headers">;
}

test.describe("parseWebhookSecret", () => {
  test("extracts a GitLab delivery's X-Gitlab-Token", () => {
    expect(parseWebhookSecret(req({ "x-gitlab-token": "glt-abc123" }))).toBe("glt-abc123");
  });

  test("still extracts a Telegram delivery's secret token (no regression)", () => {
    expect(parseWebhookSecret(req({ "x-telegram-bot-api-secret-token": "tg-abc123" }))).toBe("tg-abc123");
  });

  test("a request with no recognised header is not a routable webhook delivery", () => {
    expect(parseWebhookSecret(req({ "x-hub-signature-256": "sha256=deadbeef" }))).toBeNull();
    expect(parseWebhookSecret(req({}))).toBeNull();
  });

  test("an empty header value is treated as absent, not as the secret \"\"", () => {
    // Routing on "" would hash the empty string and could match an index entry
    // some other bug wrote; absent is absent.
    expect(parseWebhookSecret(req({ "x-gitlab-token": "" }))).toBeNull();
  });

  test("every recognised header is lowercase — Node lowercases incoming header names", () => {
    // GitLab sends `X-Gitlab-Token`; `req.headers` only ever exposes it as
    // `x-gitlab-token`, so an entry with any uppercase letter silently never
    // matches.
    for (const name of WEBHOOK_SECRET_HEADERS) {
      expect(name).toBe(name.toLowerCase());
    }
  });
});
