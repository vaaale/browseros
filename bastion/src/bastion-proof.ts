import { createHmac } from "crypto";
import type { Config } from "./config";

/**
 * The proof the Bastion gives `username`'s container (env BOS_BASTION_PROOF,
 * docker.ts) and presents on everything it sends there (x-bos-bastion-proof,
 * proxy.ts and the probes) — see gateway-contract.cjs for why it exists.
 *
 * Derived, not stored: an HMAC of the username under the Bastion's own secret,
 * with a label of its own so it is never mistaken for anything else signed
 * with that secret. Deterministic, so the Bastion knows every container's proof
 * after a restart without a store, and recognises a container created without
 * it (by an older Bastion, or before JWT_SECRET changed) by reading its env —
 * such a container is recreated at its next start (startUserContainer).
 */
export function proofFor(username: string, cfg: Config): string {
  return createHmac("sha256", cfg.jwtSecret).update(`bos-bastion-proof\0${username}`).digest("hex");
}
