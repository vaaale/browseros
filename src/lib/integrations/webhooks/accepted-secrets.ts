// Which webhook secrets are accepted RIGHT NOW (framework-free, pure).
//
// The one rule, read by every echoed-secret handler's `verify`
// (`verifyEchoedSecret`, ./verify.ts), by the routing index sync (exactly the
// accepted secrets are routable) and by the daemon's sweep that retires an
// expired `previous` (`retireExpiredPreviousSecrets`, ./manager.ts).
//
// Rotate demotes the old primary to `previous` and stamps `rotatedAt`. Before
// this rule nothing read `rotatedAt`: the replaced secret verified, and routed
// at the Bastion, until the NEXT rotation — so rotating a leaked token did not
// revoke it.

import type { WebhookSecrets } from "./types";

/**
 * How long the replaced secret is still accepted after a rotation: one hour.
 *
 * Long enough for the two things that legitimately still carry it — the user
 * pasting the new token into the provider's settings (GitLab's webhook page)
 * or BOS re-registering it (Telegram's `setWebhook`), and deliveries the
 * provider had already queued or is retrying with the old one. Short enough
 * that a token rotated BECAUSE it leaked stops working within the hour rather
 * than whenever the user next rotates.
 */
export const PREVIOUS_SECRET_GRACE_MS = 60 * 60 * 1000;

/** True while `secrets.previous` is inside its grace window at `now`. */
export function previousSecretAccepted(secrets: WebhookSecrets, now: number = Date.now()): boolean {
  return typeof secrets.previous === "string" && secrets.previous.length > 0 && now - secrets.rotatedAt < PREVIOUS_SECRET_GRACE_MS;
}

/** The secrets a delivery may carry at `now`: the primary, and the previous
 *  one during its grace window. Empty when there is no secret at all. */
export function acceptedSecrets(secrets: WebhookSecrets | null | undefined, now: number = Date.now()): string[] {
  if (!secrets) return [];
  const out: string[] = [];
  if (typeof secrets.primary === "string" && secrets.primary.length > 0) out.push(secrets.primary);
  if (previousSecretAccepted(secrets, now)) out.push(secrets.previous as string);
  return out;
}
