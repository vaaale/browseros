import "server-only";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { acceptedSecrets } from "./accepted-secrets";
import type { WebhookSecrets } from "./types";

// Shared verification helpers used by the default webhook handler.
//
// Signature scheme (default):
//   HMAC-SHA256 over the raw request body, using a shared secret. Header:
//     `X-BOS-Signature: sha256=<hex>`
//   Optional `X-BOS-Timestamp` (epoch-ms as string) is included in the signed
//   payload as `${timestamp}.${body}` when both sides opt in. Timestamp guards
//   against replay when the caller sets it; the default handler leaves it off.
//
// Handlers that use a non-HMAC scheme (e.g. Gmail's JWT bearer) bypass this
// module entirely and implement their own `verify`.

/** Generate a hex-encoded secret suitable for HMAC signing. 32 bytes = 256 bits. */
export function generateWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Compute the canonical signature header for a payload. Callers that want to
 * SIGN a webhook (e.g. tests, or a "Send test webhook" button) can use this
 * to produce the exact value the receiver expects.
 */
export function signPayload(secret: string, body: string, timestamp?: number): string {
  const mac = createHmac("sha256", secret);
  const signedText = timestamp !== undefined ? `${timestamp}.${body}` : body;
  mac.update(signedText, "utf8");
  return `sha256=${mac.digest("hex")}`;
}

/** Constant-time equality of two strings. A length mismatch is a definite
 *  non-match (`timingSafeEqual` requires equal lengths), and the length of the
 *  CONFIGURED secret is not worth protecting. Compared as bytes, so a provided
 *  value with multi-byte characters cannot reach `timingSafeEqual` unequal. */
function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Verify a signature header against the raw body + the secrets accepted now —
 * pass `acceptedSecrets(secrets)` (./accepted-secrets.ts), never
 * `[primary, previous]` by hand, or a rotated-out secret verifies forever.
 *
 * Returns true iff any candidate matches. Uses `timingSafeEqual` to avoid
 * leaking match position through timing.
 */
export function verifySignature(
  secrets: string[],
  header: string | null | undefined,
  body: string,
  timestamp?: number,
): boolean {
  if (!header) return false;
  const provided = header.trim();
  return secrets.some((secret) => Boolean(secret) && timingSafeStringEqual(provided, signPayload(secret, body, timestamp)));
}

/**
 * THE verify of a provider that ECHOES its secret in a header (GitLab's
 * `X-Gitlab-Token`, Telegram's `X-Telegram-Bot-Api-Secret-Token`): the value
 * must equal, in constant time, one of the secrets accepted at `now` — the
 * primary, the previous one during its grace window (`acceptedSecrets`) — or a
 * handler's own `extra` secret (Telegram's user-typed token).
 *
 * No accepted secret at all REJECTS. A webhook that exists but has no secret
 * yet (GitLab between Enable and Generate, a Telegram webhook enabled before
 * secrets were minted) must not be open to anyone who guesses its URL — the
 * Telegram handler accepted every delivery in that state, so a forged update
 * reached the bot's auto-reply agent.
 */
export function verifyEchoedSecret(input: {
  provided: string | null | undefined;
  secrets: WebhookSecrets | null;
  extra?: Array<string | undefined>;
  now?: number;
}): boolean {
  const candidates = [
    ...(input.extra ?? []).filter((s): s is string => typeof s === "string" && s.length > 0),
    ...acceptedSecrets(input.secrets, input.now),
  ];
  if (candidates.length === 0) return false;
  const provided = input.provided ?? "";
  if (!provided) return false;
  return candidates.some((expected) => timingSafeStringEqual(expected, provided));
}

// --- Idempotency ring buffer ---------------------------------------------
//
// A tiny in-memory LRU-ish ring of recent payload hashes. If the provider
// re-delivers the same webhook (Google Pub/Sub retries aggressively), the
// receiver skips reprocessing.

const RING_SIZE = 1000;

interface Ring {
  set: Set<string>;
  queue: string[];
}

const ring: Ring = { set: new Set(), queue: [] };

/**
 * Record a payload hash. Returns true if the hash was already present (⇒
 * caller should ack + skip); false if newly recorded (⇒ caller should process).
 */
export function markDelivery(hash: string): boolean {
  if (ring.set.has(hash)) return true;
  ring.set.add(hash);
  ring.queue.push(hash);
  if (ring.queue.length > RING_SIZE) {
    const drop = ring.queue.shift();
    if (drop !== undefined) ring.set.delete(drop);
  }
  return false;
}

/** Test-only: forget every remembered delivery. */
export function _resetDeliveryRing(): void {
  ring.set.clear();
  ring.queue.length = 0;
}

/** Compute a stable hash for use as an idempotency key. SHA-256 of the payload. */
export function hashPayload(...parts: (string | undefined)[]): string {
  const hash = createHmac("sha256", "bos-webhook-idempotency");
  for (const p of parts) {
    if (p !== undefined) hash.update(p, "utf8");
    hash.update("\x1f");
  }
  return hash.digest("hex");
}
