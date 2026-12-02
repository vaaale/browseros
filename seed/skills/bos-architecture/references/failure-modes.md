# Three failure modes that have happened for real

Each of these reached a written design, and the first two reached implementation, before anyone checked. Re-read
your draft against all three before you finish any design with a service, a port, a URL or authentication.

## 1. "The framework can't do it, so it's BOS source"

**What happened.** A feature needed non-standard HTTP verbs, a raw protocol. The reasoning went: Next.js can't do
this, so it needs `src/middleware.ts`. That is true about Next.js and false as a conclusion.

BOS already has an independent-process mechanism that was never subject to the limitation: a marketplace item's
**service facet**, a worker thread on its own port, outside Next.js. The Terminal item is the precedent.

**The rule.** Whenever your reasoning trends toward "this limitation forces a BOS-source change", check whether a
service facet sidesteps it before concluding `bos-core`.

## 2. Reachability: an invented URL

**What happened.** A correctly classified service still has to be reached by a real user once BOS runs behind a
reverse proxy (multi-user Bastion, Dokploy, Traefik, nginx), where the service's port is never exposed directly.
A design invented a plausible `/services/<id>/` path that corresponded to nothing in the proxy code.

**The rules.**
- Any design for a service with its own port reads `docs/dev/apps/services.md` §11 ("Reaching a service from
  outside the container"). It documents the mechanism that exists: `wsPath`/`httpPath` from
  `GET /api/services/<id>/config`, proxied through the Supervisor.
- If the design has a URL a client connects to, cite the doc or code that makes it real.
- A configurable port in `configSchema` defaults to `0`, never a fixed number (services.md §3, the Terminal
  incident).
- A connection URL shown to the user describes all three deployment scenarios in §11's table (Bastion,
  Supervisor-only, standalone).
- **There is no escape hatch of "the service binds no port".** Every worker-thread service that handles network
  requests binds a real port; it is the only thing the proxy can forward to. A delegation once asserted a WebDAV
  service "does NOT bind a port", and was "exposed through a path-proxy mechanism" that does not exist. The design
  was rewritten across several rounds to match it, destroying a correct one. Verify such a claim (§6 of the skill);
  never apply it.

## 3. A worker thread importing BOS source, or reinventing its auth

**What happened.** A worker-thread service runs unbundled, outside the `@/` module graph. It cannot import any BOS
source module: not `@/lib/secrets/service-secrets`, nothing under `src/`.

One design's Classification, Principles check, File plan and an ADR all claimed the worker would call
`createSecret()`/`verifySecret()` directly. Its own Auth section meanwhile implemented a self-contained token
scheme, so the document contradicted itself.

The "fix", a self-contained `crypto.randomBytes` plus a hash in config, is **also wrong** for anything Bastion routes
to headlessly. Such a token is never registered in `credentials-index.json`, so Bastion rejects every request before
it reaches the service.

**The rules.**
- A service reaches BOS one way: a loopback HTTP call to a real BOS API route
  (`fetch('http://localhost:<port>/api/...')`), as it does for the VFS.
- For a headless client's auth, it uses the bridge in `docs/dev/features/headless-client-auth.md` ("Worker-thread
  services"):
  - mint, list and revoke through `/api/secrets/<service>`;
  - verify through a loopback `POST /api/secrets/<service>/verify`.
- Search every section of your draft, not only Auth, for a claim that the service imports, calls or "reuses" a
  `src/lib/...` module, and reconcile it.
