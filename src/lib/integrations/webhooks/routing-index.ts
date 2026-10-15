import "server-only";
import { createHash } from "node:crypto";
import { writeIndexEntry, removeIndexEntry } from "@/lib/secrets/credentials-index";

// The Bastion routing half of a webhook's secret lifecycle.
//
// A webhook delivery is an UNAUTHENTICATED INBOUND POST: no cookie, no
// Authorization header. On a Bastion-fronted deployment the only thing the
// gateway can route by is the provider's secret header, which it resolves as
// sha256(rawSecret) against every provisioned user's
// data/system/credentials-index.json (034-secrets-authentication,
// bastion/src/credential-routing.ts). If the container never recorded that
// hash, Bastion answers 401 and the receiver route — and therefore the
// handler's own `verify()` — never runs at all.
//
// This module owns the POLICY, not just the plumbing: exactly the secrets a
// handler's `verify()` would accept are routable, every hash the handler
// recorded before and no longer accepts is revoked, and the handler persists
// what it recorded so teardown is exact rather than best-effort. That policy
// was previously written out by hand inside the Telegram handler; the GitLab
// handler omitted it entirely and 401'd every delivery at the gateway. A gate
// like this belongs in one place at any call count (AGENTS.md §1.3).
//
// The index is NEVER authentication. It tells Bastion which container a
// credential might belong to; the handler's `verify()` remains the
// authoritative check (FR-011, the same routes-vs-authenticates split as
// FR-007).
//
// A provider that SIGNS rather than echoes its secret (Gmail's Pub/Sub JWT)
// must not use this at all — there is no raw secret on the wire to hash, so
// an entry would route nothing and would only widen the index.

/** The fast, unsalted hash Bastion computes per inbound request. Deliberately
 *  NOT the slow salted hash used for authoritative secret verification — see
 *  credentials-index.ts. */
export function routingSecretHash(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/**
 * Make exactly `secrets` routable for `service`, and nothing else this handler
 * previously registered.
 *
 * Returns the hashes now recorded — the caller MUST persist them (in its
 * webhook config `extras`) and pass them back as `recordedHashes` next time,
 * otherwise a later revocation cannot find the entry it needs to remove and a
 * withdrawn secret keeps routing.
 *
 * Revocations are applied before additions so that rotating onto a previously
 * revoked value can never leave the index without it.
 */
export async function syncRoutingSecrets(input: {
  /** Credentials-index service name, e.g. "gitlab-webhook". */
  service: string;
  /** Every raw secret the handler's `verify()` currently accepts. Empty means
   *  "revoke everything" — what disable/delete want. */
  secrets: Array<string | undefined>;
  /** Hashes this handler recorded on its previous sync. */
  recordedHashes: string[];
}): Promise<string[]> {
  const hashes: string[] = [];
  for (const secret of input.secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    const hash = routingSecretHash(secret);
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  for (const stale of input.recordedHashes) {
    if (!hashes.includes(stale)) await removeIndexEntry(stale);
  }
  for (const hash of hashes) {
    await writeIndexEntry(hash, input.service);
  }
  return hashes;
}
