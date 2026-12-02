// The container's front door: who may come in through the Supervisor's public
// port (public-server.mjs), decided once for HTTP requests and WebSocket
// upgrades alike.
//
// Behind the Bastion, BOS trusts what arrives — it has no login of its own, a
// request with no claim header is a trusted local call (auth-scope.ts), and the
// same-origin guard passes anything without Sec-Fetch-Site. That is only sound
// if what arrives came through the Bastion, or from inside this container. So
// a request is admitted when it is
//   - from loopback — this container's own processes: BOS calling itself, its
//     worker-thread services, the image's HEALTHCHECK. Recognised by the TCP
//     peer address, which a client cannot choose, never by a header; or
//   - carrying THIS container's Bastion proof (gateway-contract.cjs), which
//     the Bastion gave it at creation and adds to everything it forwards.
// Anything else — another user's container, were network isolation ever to
// fail — is refused 403. The proof is removed here and goes no further.
//
// A request the Bastion routed by a service secret (`x-bos-auth-scope:
// secret:<service>`) is then confined to that service's own routes
// (secretMayReach, gateway-contract.cjs) — the same declaration the Bastion
// enforces before forwarding, checked again here, at the one door every route
// sits behind: Next's routes and /__supervisor/* alike. The path is judged as
// the router resolves it, and the request is re-addressed to that path.
//
// A container created by an older Bastion has no proof in its env: it admits
// loopback only, and says why — the Bastion recreates it at its next start.
// Outside the Bastion (local, supervised or not) there is no door to keep.
//
// The Supervisor binds its own Next servers to loopback behind the Bastion
// (proc.mjs, base.mjs), so this port is the only way in.
import { timingSafeEqual } from "node:crypto";
import {
  PROOF_HEADER,
  AUTH_SCOPE_HEADER,
  resolveRequestPath,
  BROWSER_PROXY_SCOPE,
  isBrowserProxyGet,
  secretMayReach,
  secretScopeService,
} from "../../../bastion/src/gateway-contract.cjs";

/** Is `address` a loopback peer — 127.0.0.0/8 (also IPv4-mapped) or ::1? */
export function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  return address === "::1" || /^(::ffff:)?127\./.test(address);
}

function proofMatches(expected, presented) {
  if (typeof presented !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Confine delegated credentials to their authorized routes. */
function confineAuthScope(req) {
  if (req.headers[AUTH_SCOPE_HEADER] === BROWSER_PROXY_SCOPE) {
    const { pathname, search } = resolveRequestPath(req.url);
    if (!isBrowserProxyGet(req.method, pathname)) {
      return { status: 403, error: "A Browser ticket may reach only proxy GET routes." };
    }
    req.url = pathname + search;
    return null;
  }
  const service = secretScopeService(req.headers[AUTH_SCOPE_HEADER]);
  if (service === null) return null;
  const { pathname, search } = resolveRequestPath(req.url);
  if (!secretMayReach(service, pathname)) {
    return { status: 403, error: `A secret of service "${service}" may reach only that service's own routes.` };
  }
  req.url = pathname + search;
  return null;
}

/**
 * @param {{ behindBastion: boolean, proof: string }} opts — `proof` is this
 *   container's BOS_BASTION_PROOF ("" when it was created without one).
 * @returns {(req: import("node:http").IncomingMessage) => null | { status: number, error: string }}
 *   null to admit; otherwise the refusal to answer.
 */
export function createFrontDoor({ behindBastion, proof }) {
  return function admit(req) {
    const presented = req.headers[PROOF_HEADER];
    delete req.headers[PROOF_HEADER];
    if (!behindBastion) return null;
    if (isLoopbackAddress(req.socket?.remoteAddress)) return confineAuthScope(req);
    if (!proof) {
      return {
        status: 403,
        error: "This BOS container was created without a Bastion proof, so it admits only its own processes. The Bastion recreates it at its next start (restart it from the account page).",
      };
    }
    if (!proofMatches(proof, presented)) {
      return { status: 403, error: "Refused: this request did not come through the Bastion." };
    }
    return confineAuthScope(req);
  };
}
