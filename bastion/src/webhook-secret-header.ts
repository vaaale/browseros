import type { IncomingMessage } from "http";

// Webhook secret-header extraction (034-secrets-authentication).
//
// Webhook providers deliver with NO cookie and NO Authorization header — their
// shared secret rides in a provider-specific header instead. Resolution of
// that secret is protocol-agnostic (credential-routing.ts's credentials-index
// scan, the same one Basic-auth routing uses); only the EXTRACTION point is
// provider-shaped, which is all this module is.
//
// It lives apart from proxy.ts on purpose. proxy.ts imports
// http-proxy-middleware, express and dockerode, none of which are installed in
// a plain BOS checkout (bastion/ is a separate sub-project with its own
// package.json — see AGENTS.md §7), so a test of the header list could not run
// there. The list is the half of the contract that gets forgotten, so it is
// the half that needs a test that actually runs.
//
// ADDING A PROVIDER IS TWO EDITS, and either one alone still yields a 401:
//   1. its header name here, and
//   2. the container-side webhook handler recording sha256(secret) in the
//      credentials index (src/lib/integrations/webhooks/routing-index.ts).
// GitLab shipped with (2) missing and was 401'd at the gateway; when that was
// fixed, (1) was still missing and it was 401'd at the gateway just the same.

/** The subset of a request both transports share — an Express `Request` and a
 *  bare `IncomingMessage` alike. */
type HeaderCarrier = Pick<IncomingMessage, "headers">;

/** Header names that carry a provider's shared secret verbatim.
 *
 *  - Telegram echoes `setWebhook`'s `secret_token` on every delivery.
 *  - GitLab echoes the project's configured "Secret token" — its scheme is a
 *    plain echo, not an HMAC signature, so the raw secret is on the wire and
 *    is hashable for routing exactly like Telegram's.
 *
 *  A provider that signs rather than echoes (Gmail's Pub/Sub JWT) can NEVER
 *  appear here: there is no raw secret in the request to hash. */
export const WEBHOOK_SECRET_HEADERS = [
  "x-telegram-bot-api-secret-token",
  "x-gitlab-token",
] as const;

/** The presented secret from the first recognised header, or null when the
 *  request carries none (i.e. it is not a webhook delivery we can route). */
export function parseWebhookSecret(req: HeaderCarrier): string | null {
  for (const name of WEBHOOK_SECRET_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}
