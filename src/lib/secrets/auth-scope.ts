import "server-only";
import type { NextRequest } from "next/server";
import { behindBastion } from "@/lib/system/bastion";
import { AUTH_SCOPE_HEADER } from "../../../bastion/src/gateway-contract.cjs";

// Trusted-claim consumption for the "generic secret" mechanism
// (034-secrets-authentication). Bastion (bastion/src/proxy.ts) is the ONLY
// place that ever verifies a raw credential — a session JWT's signature, or
// a presented secret's hash against credentials-index.json — and asserts the
// verified result downstream as sanitized `x-bos-auth-scope`/`x-bos-auth-role`
// headers, stripping any client-supplied value first. Code in this container
// must never re-verify a raw credential itself; it only ever consumes these
// already-verified claims. This is the same "gateway verifies, origin trusts
// an injected header" pattern any JWT-terminating reverse proxy uses.
//
// `x-bos-auth-scope` is exactly one of:
//   "session"          — a verified browser session (Bastion's Session)
//   "browser-proxy"    — a signed ticket restricted to proxy GET requests
//   "secret:<service>" — a headless request routed by a per-service secret,
//                        never validated as a session at all
// absent entirely      — the request never crossed Bastion (a same-container
//                        loopback call, or this instance isn't running behind
//                        a Supervisor/Bastion at all)
//
// "Absent means loopback" holds because nothing else gets in: behind the
// Bastion the container's front door (tools/supervisor/lib/front-door.mjs)
// refuses any request that is neither from loopback nor carrying the
// container's Bastion proof, and the Supervisor's Next servers listen on
// loopback only (docs/dev/deployment.md § "The container's front door").

/** True when this BOS instance is running behind Bastion (multi-user) — the
 *  only deployment mode where `x-bos-auth-scope` is ever set or meaningful. A
 *  locally supervised BOS is not: its Supervisor proxies without asserting any
 *  scope (src/lib/system/bastion.ts). */
export function multiUserMode(): boolean {
  return behindBastion();
}

/** Whether the incoming request is permitted to perform a session-only
 *  (browser-authenticated) operation — minting/listing/revoking a secret, or
 *  any future admin-only surface. A per-service secret NEVER satisfies this,
 *  regardless of which service minted it or how "valid" it is for its own
 *  narrow purpose — Bastion asserts "session" only for a verified session,
 *  never for a routed secret (see proxy.ts). In standalone/plain-dev mode
 *  (no Supervisor/Bastion in front at all) there is nothing to check — the
 *  whole container is already a single local user's trust boundary. */
export function hasSessionScope(req: NextRequest): boolean {
  if (!multiUserMode()) return true;
  return req.headers.get(AUTH_SCOPE_HEADER) === "session";
}

/** Whether the incoming request carries NO Bastion-asserted scope at all —
 *  meaning it never crossed Bastion (a genuine same-container loopback call,
 *  the only kind a service's own worker thread ever makes to verify a
 *  candidate secret), or this instance isn't running behind a Supervisor at
 *  all. Restricts a route to loopback-only callers without inventing a
 *  separate "is this really 127.0.0.1" mechanism: Bastion ALWAYS sets this
 *  header to something (session or secret:<service>) for any request that
 *  actually crossed it, so its absence is the reliable signal. */
export function isLoopbackOnly(req: NextRequest): boolean {
  if (!multiUserMode()) return true;
  return req.headers.get(AUTH_SCOPE_HEADER) === null;
}
