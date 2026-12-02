// THE contract between the Bastion and a user container's front door.
//
// The Bastion (bastion/src/proxy.ts) and, inside every user container, the
// Supervisor (tools/supervisor/, the container's one public port) are two
// separate programs that must agree on what a request crossing between them
// carries and on who may send what. Every such agreement is written here,
// once, and both sides import it — the Bastion through tsc (`allowJs`), the
// Supervisor as a plain ESM import of CommonJS, BOS's own server code through
// Next's bundle. Self-contained, no imports, so all three loaders reach the
// same file (the same reason tools/supervisor/redact.cjs is CommonJS). It sits
// in bastion/src because the Bastion's image is built from bastion/ alone;
// a user container runs a full clone of the repository, bastion/ included.
"use strict";

// ── "Behind the Bastion" ───────────────────────────────────────────────────
//
// Whether this BOS runs in a user container the Bastion spawned — the one
// deployment where requests arrive through the Bastion's proxy and where the
// container itself is the run_command sandbox. One question, one answer, for
// BOS (src/lib/system/bastion.ts) and its Supervisor alike: run-command.ts,
// auth-scope.ts and the session route each used to ask it themselves, as
// `!!process.env.BOS_PUBLIC_PORT` — the Supervisor's public port, which
// run-dev-supervisor.sh sets too, so every locally supervised BOS answered
// "yes" (tests/services/behind-bastion.test.ts).
//
// The Bastion says so explicitly: BOS_BASTION=1 (bastion/src/docker.ts). A
// container created before that flag existed carries no flag at all — a
// stopped container is restarted with its original env, and promote is
// code-only — so an absent flag falls back to the one thing every Bastion
// container has had from the first one (2026-07-07): BOS_DATA_DIR=/app/data.

const BASTION_FLAG_ENV = "BOS_BASTION";
const BASTION_DATA_DIR = "/app/data";

/**
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 */
function behindBastion(env) {
  const flag = env[BASTION_FLAG_ENV];
  if (flag !== undefined) return flag === "1";
  return env.BOS_DATA_DIR === BASTION_DATA_DIR;
}

// ── The Bastion proof ──────────────────────────────────────────────────────
//
// BOS has no login of its own; behind the Bastion it trusts what arrives,
// because the Bastion authenticated it. That trust must not extend to anything
// that merely reaches the container's port — another user's container, if
// network isolation (docs/dev/deployment.md § "User networks") ever failed.
// So the Bastion gives each container a secret of its own at creation, in its
// env (PROOF_ENV), and adds it to every request it forwards there
// (PROOF_HEADER), having stripped whatever the client sent. The container's
// front door refuses a request that is neither from loopback (the container's
// own processes) nor carrying the proof (tools/supervisor/lib/front-door.mjs).
// One container's proof is worth nothing at another's door.

const PROOF_HEADER = "x-bos-bastion-proof";
const PROOF_ENV = "BOS_BASTION_PROOF";

// ── Claim headers ──────────────────────────────────────────────────────────
//
// What the Bastion asserts about a request it verified (proxy.ts), and BOS
// reads (src/lib/secrets/auth-scope.ts): `session` — a signed-in user —, or
// `secret:<service>` — a request routed by a service secret, never a session.

const AUTH_SCOPE_HEADER = "x-bos-auth-scope";
const AUTH_ROLE_HEADER = "x-bos-auth-role";
const BROWSER_PROXY_SCOPE = "browser-proxy";
const PROXY_PREFIX = "/api/proxy/";
const PROXY_TICKET_PREFIX = PROXY_PREFIX + "_ticket/";
const PROXY_TICKET_HEADER = "x-bos-proxy-ticket";

/** @param {string} ticket */
function isProxyTicket(ticket) {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(ticket);
}

/** @param {string | undefined} method @param {string} pathname */
function isBrowserProxyGet(method, pathname) {
  return method === "GET" && (
    pathname === PROXY_PREFIX.slice(0, -1) || pathname === PROXY_PREFIX ||
    (pathname.startsWith(PROXY_PREFIX) && /^https?\/[^/]/.test(pathname.slice(PROXY_PREFIX.length)))
  );
}

// ── Where a service secret may reach ───────────────────────────────────────
//
// A service secret is a narrow credential: a WebDAV mount's password, a
// webhook provider's echoed token. The Bastion routes a request carrying one
// to the user who minted it (credential-routing.ts) — and used to forward it
// to ANY path there, so a laptop's WebDAV password or a GitLab project's
// webhook token could read every file, run the assistant, promote code. Now a
// request routed by `service`'s secret reaches only that service's own
// surface:
//
//   - a webhook provider's secret (WEBHOOK_PROVIDERS): its one receiver route;
//   - any other service's — an item service's, minted through
//     /api/secrets/<service> under its own id (headless-client-auth.md): its
//     own traffic through the Supervisor, /__supervisor/services/<service>/…,
//     which the service verifies itself (/api/secrets/<service>/verify).
//
// Nothing else. A BOS feature whose headless client must reach another route
// adds that route here; there is no other list. The Bastion refuses an
// out-of-scope request before forwarding it (proxy.ts) and the container's
// front door refuses it again (tools/supervisor/lib/front-door.mjs), both
// through secretMayReach — one declaration, two doors.

/** Webhook providers whose secret is echoed in a header of their own: that
 *  header (lowercase — Node lowercases incoming names), the credentials-index
 *  service their handler records it under
 *  (src/lib/integrations/webhooks/routing-index.ts), and the one receiver
 *  route a delivery may reach (src/lib/integrations/webhooks/manager.ts,
 *  webhookUrl). A provider that signs rather than echoes (Gmail's Pub/Sub JWT)
 *  has no raw secret on the wire to route by and is not listed. */
const WEBHOOK_PROVIDERS = [
  {
    header: "x-telegram-bot-api-secret-token",
    service: "telegram-webhook",
    path: "/api/integrations/webhooks/telegram/bot",
  },
  {
    header: "x-gitlab-token",
    service: "gitlab-webhook",
    path: "/api/integrations/webhooks/gitlab/webhooks",
  },
];

/** The Supervisor's route for a service's own traffic (public-server.mjs). */
const SERVICE_SURFACE = "/__supervisor/services/";
/** A service id as that route matches it. */
const SERVICE_ID = /^[a-zA-Z0-9._-]+$/;

/**
 * A request path as the container resolves it — WHATWG URL parsing, as the
 * Supervisor's router and Next do: dot segments removed, `%2e` included — so
 * the path judged is the path served.
 * @param {string | undefined} url  a request-target (`/a/b?c`)
 * @returns {{ pathname: string, search: string }}
 */
function resolveRequestPath(url) {
  const parsed = new URL(url || "/", "http://bos.invalid");
  return { pathname: parsed.pathname, search: parsed.search };
}

/**
 * May a request routed by `service`'s secret reach `pathname` (resolved by
 * resolveRequestPath)?
 * @param {string} service
 * @param {string} pathname
 * @returns {boolean}
 */
function secretMayReach(service, pathname) {
  const webhook = WEBHOOK_PROVIDERS.find((p) => p.service === service);
  if (webhook) return pathname === webhook.path;
  if (!SERVICE_ID.test(service) || service === "." || service === "..") return false;
  const surface = SERVICE_SURFACE + service;
  return pathname === surface || pathname.startsWith(`${surface}/`);
}

/** The service a `secret:<service>` scope claim names, or null for any other
 *  value (`session`, absent). */
function secretScopeService(scope) {
  return typeof scope === "string" && scope.startsWith("secret:") ? scope.slice("secret:".length) : null;
}

module.exports = {
  BASTION_FLAG_ENV,
  behindBastion,
  PROOF_HEADER,
  PROOF_ENV,
  AUTH_SCOPE_HEADER,
  AUTH_ROLE_HEADER,
  BROWSER_PROXY_SCOPE,
  PROXY_PREFIX,
  PROXY_TICKET_PREFIX,
  PROXY_TICKET_HEADER,
  isBrowserProxyGet,
  isProxyTicket,
  WEBHOOK_PROVIDERS,
  resolveRequestPath,
  secretMayReach,
  secretScopeService,
};
