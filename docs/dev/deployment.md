# BrowserOS — Docker Multi-User Deployment

## Architecture

```
Browser ──► bastion:80 ──► bos-{username}:8090 (Supervisor)
```

The bastion handles authentication, per-user container lifecycle, and proxies all HTTP and WebSocket traffic to each user's BOS instance. Containers are spawned dynamically on first login and then run until explicitly stopped (there is no idle reaper).

Each user gets three isolated volumes:
- **`src/`** — a git clone of BOS source they can freely mutate
- **`data/`** — their runtime data (VFS, conversations, agent state)
- **`bos-nm-{username}`** — their own `node_modules` Docker volume

## Quick start

### 1. Build the BOS image
```bash
docker build -t browseros:latest .
```

Optional. If `BOS_IMAGE` doesn't exist when a user's container is first
created, the bastion builds it automatically from `BOS_REPO_PATH` — see
[Automatic image builds](#automatic-image-builds). Building it up front just
means the first login isn't waiting on it.

### 2. Build the bastion image
```bash
docker compose build bastion
```

### 3. Configure
```bash
cp .env.example .env
# Edit .env — JWT_SECRET is required:
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env
```

No network needs manual setup. Compose creates `bos-net` on first `up`; it holds
the bastion and the infrastructure it talks to (Keycloak, the voice services) —
**no user container is on it**. Each user's container gets a network of its own,
created by the bastion — see [User networks](#user-networks).

### 4. Set the admin password (Simple auth)
```bash
docker compose up -d bastion
docker compose logs bastion | grep "First-run setup"
# [bastion] First-run setup is open. Set the admin password at http://localhost/app/setup?token=…
```

Open that link and choose the admin password (at least 8 characters); the
admin is `ADMIN_USER` (default `admin`). First-run setup is open **only while
`/data/users.yml` does not exist**, and only to whoever holds the one-time
token the Bastion prints to its log at start — `POST /setup` is
unauthenticated by nature, so without the token whoever reached a fresh,
internet-facing deployment first would become its admin. The token lives in
the Bastion's memory only (a restart prints a new one) and is spent once setup
has created `users.yml`. See [First-run setup](#first-run-setup-and-the-last-admin).

### 5. Log in
Visit `http://localhost` — you will be redirected to the login page.

---

## Simple auth setup

`AUTH_PROVIDER=simple` (the default) reads users from `/data/users.yml` inside the bastion container (persisted to the `bastion-data` Docker volume).

### File format
```yaml
users:
  alice:
    passwordHash: "$2b$12$..."
    admin: true
  bob:
    passwordHash: "$2b$12$..."
    admin: false
```

### Generate a password hash
```bash
node -e "const b = require('bcryptjs'); console.log(b.hashSync('mypassword', 12));"
```

The file is hot-reloaded by `chokidar` — changes take effect immediately without a bastion restart.
The Bastion writes it temp-then-rename (mode `0600`), always read-modify-write
against the file itself, so a hand edit is never lost to a stale in-memory copy.

**A `users.yml` that cannot be read is an error, never "no users".** At start,
a file that exists but cannot be read, does not parse, has no `users:` map, or
has an entry without `passwordHash`/`admin`, stops the Bastion with an error
naming the file — nothing is overwritten. A hot reload that fails the same way
keeps the users last read and logs the cause (a half-saved edit must not sign
everyone out); the next change made through the Bastion then fails naming the
file. Names outside `[a-z0-9_-]` stay in the file but are never a user.

### First-run setup and the last admin

`GET /setup/state` answers `needsBootstrap: true`, and `POST /setup` accepts
`{ password, token }`, **only while `users.yml` does not exist (`ENOENT`)** —
never because it has no admin left, and never because it could not be read.
The setup creates the file exclusively (`link(2)`, so a file that appeared in
the meantime is refused with 409, never replaced). A wrong or missing token is
403. If an operator removes `users.yml` on a running Bastion, setup reopens and
a new token is printed.

The last admin can be neither deleted nor demoted — both are refused naming
them (`Cannot delete "root": they are the last admin …`) — so a live
deployment can never fall back into first-run setup. Regression cover:
`tests/bastion/setup-takeover.test.ts`.

### Login audit log

Every credential check made by the simple provider is appended to
`/data/audit/login.log` inside the bastion container (the `bastion-data`
volume), one JSON object per line — `bastion/src/audit-log.ts`:

```json
{"ts":"2026-09-16T09:12:44.118Z","event":"login","outcome":"failure","username":"alice","reason":"bad_password","isAdmin":null,"ip":"::ffff:10.0.0.4","forwardedFor":"203.0.113.9","userAgent":"Mozilla/5.0 …"}
```

- `event` — `login` (a credential check against `POST /login`) or
  `bootstrap_admin` (first-run setup minting the initial admin session, the one
  path that grants a session without a password check — it requires the
  one-time setup token instead).
- `reason` — on failure: `unknown_user`, `bad_password`, `missing_credentials`
  or `provider_error`. The HTTP response deliberately collapses the first two
  into a single "Invalid credentials" to avoid user enumeration; the log keeps
  them apart, which is what makes a credential-stuffing sweep legible
  afterwards. Passwords are never recorded.
- `ip` is the TCP peer — i.e. the reverse proxy's address when one sits in
  front of the bastion. `forwardedFor` is the raw `X-Forwarded-For` header,
  client-controlled and spoofable unless a trusted proxy overwrites it; the two
  are kept separate rather than collapsed so the log never implies more
  certainty than it has.

The active file rotates at 5 MB, keeping `login.log.1` … `login.log.5` (so an
unauthenticated login flood cannot fill the disk). It is deliberately **not**
under `/data/logs/`, which holds per-user provisioning logs that are surfaced
in the admin UI and deleted along with the user.

**Keycloak deployments have no such file.** There the IdP performs the
credential check and owns that trail; the bastion never sees a password, so
`initAuditLog()` disables the module outright for any non-simple provider.

Tail it with:
```bash
docker compose exec bastion tail -f /data/audit/login.log
```

---

## Sessions

A session is identity, never authority (`bastion/src/sessions.ts`):

- **The cookie** `bos_session` is a JWT signed with `JWT_SECRET` carrying only
  `{ username, sid }`. `sid` names a session the Bastion holds in
  `/data/sessions.json` (keyed by its SHA-256, written temp-then-rename), so a
  cookie is valid only while that session exists — and the store survives a
  restart.
- **Every request re-reads the user** from the one user store — `users.yml`
  under Simple, the record of users Keycloak signed in
  (`/data/keycloak-users.json`) under Keycloak. A user who no longer exists has
  no session (and that session is dropped), and `isAdmin` — for `/admin/**`,
  `/account/me` and the `x-bos-auth-role` claim the proxy asserts — is what the
  store says *now*. Demoting or promoting a user takes effect on their next
  request without signing them out.
- **Ending a session is real.** `POST /logout` ends this session (the cookie
  value is dead even if replayed); `POST /logout {"everywhere": true}` (the
  account page's **Sign out everywhere**) ends all of the user's sessions.
  Changing a password — by the user or an admin — ends every session the user
  has (the user changing their own gets a fresh one), and deleting a user ends
  theirs and stops their container (`bastion/src/user-admin.ts`).
- **Rolling window.** A session idles out after 8 hours; a request past half
  that re-issues the cookie and extends the server-side session. The re-issued
  cookie carries no authority, so it can never outlive a deleted user.
- **No instance for an unknown user.** `getOrProvision` (`lifecycle.ts`), the
  one path that starts or provisions an instance — page requests by session or
  by secret, the admin's **Start** — refuses a name the user store does not
  know (`UnknownUserError`), and so does an admin re-provision; the admin API
  answers 404.
- **A stop that fails is an error, never "stopped".** Only Docker's absent
  answers are absence — 404, and for a stop 304 "already stopped"
  (`bastion/src/docker.ts`); a daemon that fails reaches the caller of
  `stopInstance`: deleting a user, the admin's **Stop** and the account page's
  **Wipe data** report it, and Wipe data deletes nothing under a container it
  could not stop. Regression cover: `tests/bastion/docker-absence.test.ts`.
- **Cookie attributes.** Every Bastion cookie (`bos_session`, `oidc_state`) is
  `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when the Bastion is served
  over https: `PUBLIC_URL` starts with `https://`, or the request arrived over
  TLS, or — behind Traefik/Dokploy, where TLS ends at the proxy —
  `X-Forwarded-Proto: https`. The header is trusted in one direction only: it
  can add `Secure`, never remove it, and a client spoofing it on plain http only
  makes its own cookie unusable. Plain-http local development is unaffected.
- **Under Keycloak**, the IdP owns users and roles and the Bastion holds no
  admin-API credential, so a role or account change made in Keycloak reaches
  the Bastion at the user's next sign-in; until then their session keeps the
  admin flag of their last sign-in. To cut a Keycloak user off at once, end
  their Keycloak session and remove their entry from `keycloak-users.json`:
  the file is read on every request (never cached), so their next request has
  no session (and it is ended), and lifecycle will not start their instance.
  Setting an entry's `isAdmin` to `false` by hand likewise takes the admin
  portal away on the next request, until their next sign-in records what
  Keycloak says. A sign-in updates the file by read-merge-write of the file as
  it is *now* (temp-then-rename), so it never writes a removed entry back. A
  file that cannot be read or is not a version-1 record is an error naming it
  — the request fails (500) and a sign-in is refused — never "no users", which
  would end every session and let the next sign-in replace the record. The
  admin portal cannot list or remove Keycloak users (`listUsers` answers `[]`,
  delete answers 400); the file is the one place. Regression cover:
  `tests/bastion/keycloak-login-flow.test.ts`.

A session minted before server-side sessions (no `sid`) is refused, so
deploying this signs every user out once. Regression cover:
`tests/bastion/session-authority.test.ts`.

## Keycloak setup

### 1. Start with the Keycloak override
```bash
docker compose -f docker-compose.yml -f docker-compose.keycloak.yml up -d
```

This starts Keycloak on port 8080 with the bundled `bos` realm pre-imported.

### 2. Configure bastion
In `.env`:
```env
AUTH_PROVIDER=keycloak
KEYCLOAK_ISSUER=http://keycloak:8080/realms/bos
KEYCLOAK_CLIENT_ID=bos-bastion
KEYCLOAK_CLIENT_SECRET=change-me-in-production
```

### 3. Add redirect URI in Keycloak admin
Log in at `http://localhost:8080` (admin/admin), navigate to `Clients → bos-bastion → Settings`, add `http://localhost/auth/callback` to Valid redirect URIs.

### How a Keycloak sign-in is protected

`GET /auth/keycloak` starts one **login attempt** (`KeycloakProvider.beginLogin`,
`bastion/src/auth/keycloak.ts`): a crypto-random `state`, `nonce` and PKCE
`code_verifier` (openid-client's `generators`, 32 random bytes each). The
verifier and nonce stay in the Bastion's memory, bound to the state; only the
state (in the URL, and in the `httpOnly` `oidc_state` cookie that binds the
browser to the attempt) and the S256 challenge leave it. `GET /auth/callback`
completes only the attempt the browser's cookie names (`completeLogin`): the
attempt is consumed whatever the outcome (single-use), refused when older than
five minutes, and the ID token must carry the attempt's nonce. A refused
sign-in is logged with its reason and sent to `/app/login?error=auth_failed`.

Two consequences: a Bastion restart mid-login fails that login (sign in again),
and the verifier is never derivable from anything in a URL — it once *was* the
state, which travels to Keycloak and back in the URL, cancelling PKCE. Regression
cover: `tests/bastion/keycloak-login-flow.test.ts` (a stub realm on loopback).

---

## Headless (non-browser) client auth

A request with no session cookie but a parseable `Authorization: Basic
<...>` header is routed by `bastion/src/credential-routing.ts`, independent
of `AUTH_PROVIDER`: it hashes the presented password and scans every
provisioned user's `data/system/credentials-index.json` for a match — never
by asking Keycloak or the simple-auth users file to resolve a username, and
without any identity-provider admin-API credential configured anywhere. This
means it behaves identically under both auth providers, and — critically for
Keycloak, where Bastion holds no local user directory — works even though
Bastion cannot ask "who owns this credential" at all.

That companion index is written by any BOS service that mints a credential
through `src/lib/secrets/service-secrets.ts`. Adding a new headless-auth
service requires **no Bastion changes** — see
`docs/dev/features/headless-client-auth.md` for the full mechanism and how a
BOS feature adopts it.

A request routed by a secret reaches **only its own service's surface** —
`/__supervisor/services/<service>/…` for an item service, the one receiver route
for a webhook provider — and is `403` anywhere else, at the Bastion and again at
the container's front door (`secretMayReach`, `bastion/src/gateway-contract.cjs`;
headless-client-auth.md § "Where a routed secret may go").

---

## Automatic image builds

`BOS_IMAGE` (default `browseros:latest`) is the one prerequisite a user
container cannot be created without, and it is shared by every user — there is
no per-user image. `ensureBosImage()` therefore runs inside
`createBosContainer()` in `bastion/src/docker.ts`, the single place
`cfg.bosImage` is ever used: if the tag is missing it is built from
`BOS_REPO_PATH` (default `/bos-src`, the deployment's own source checkout)
before the container is created.

Putting it at that choke point means every path that makes a container is
covered by construction — first provision, `rebuild-nm`, `reset-data`, full
re-provision, and the stale-container self-heal in `lifecycle.ts` — rather
than each remembering to check. Before this, creating a user in the admin
portal and logging in as them died on the daemon's `No such image: <tag>`,
and an operator had to notice and press **Build image** in the admin portal
by hand before *any* user could log in.

Notes:

- **Progress is visible.** The build takes minutes on a cold deployment, so
  `Step n/m` lines are reported through the provisioning log — the same
  channel the "starting your instance" status page polls. Without that the
  first login looks like a hang.
- **One build per tag.** `buildImageCoalesced()` holds a single in-flight
  build per tag, shared by the automatic path *and* the admin portal's
  explicit **Build image** action (whose `409 "A build is already in
  progress"` now reflects both). Two first-time logins at once, or an admin
  build racing a login, join one build instead of racing on the tag. Only the
  caller that started it streams progress.
- **Failure is diagnosable.** A failed build raises `Image "<tag>" is missing
  and could not be built automatically from <path>: <reason>`, and the tag is
  re-checked against the daemon afterwards, so a build that "succeeds"
  without producing the tag fails here rather than later at
  `createContainer`.
- It does **not** rebuild an image that already exists. Updating a
  deployment's image is still an explicit action (admin portal → Build image,
  or `docker build` on the host).

Regression cover: `tests/bastion/image-autobuild.test.ts` (real Docker
integration tests; they self-skip when no daemon is reachable).

---

## WebSocket upgrades through the Bastion

A WebSocket upgrade does **not** go through Express. `server.on("upgrade")` is
an event on the HTTP server itself, so none of the middleware stack runs for
it: not the auth router, not the proxy middleware, not even `cookie-parser`.
Everything an upgrade needs is therefore done explicitly by
`createBosProxy(...).upgrade(server)`, which `bastion/src/index.ts` must call
with the server the middleware is mounted on:

1. Strip any client-supplied `x-bos-auth-scope`/`x-bos-auth-role` headers.
2. Authenticate — the session cookie read straight out of the raw `Cookie`
   header (`authenticateToken` + `sessionTokenFromCookieHeader`, the same
   verdict as HTTP: server-side session and user store included), or a
   headless per-service secret via the same `resolveCredential` path HTTP
   uses. There is no `/login` redirect fallback: a 302 means nothing to a
   WebSocket client, so an unauthenticated upgrade is refused outright with
   `401` + `WWW-Authenticate` written onto the raw socket.
3. Assert the verified claim headers, plus `x-bos-username`. (The HTTP path
   injects that one via http-proxy's `proxyReq` hook, which is **not** emitted
   for upgrades — it emits `proxyReqWs` — so the upgrade path sets it on the
   request's own headers, which are what get forwarded.)
4. Dispatch to exactly one user's proxy instance. A WebSocket cannot wait out
   a cold start the way the HTML status page does, so an instance that isn't
   `running`/`unhealthy` yet is refused with `503` rather than triggering
   provisioning; the page that opened the socket is itself served over HTTP,
   which does start the instance.

### The per-user proxies must keep `ws: false`

`createBosProxy` builds one `createProxyMiddleware` instance **per user**, each
pinned to that user's own container. Setting `ws: true` on them is a latent
outage plus an auth bypass, and both halves actually happened:
http-proxy-middleware lazily self-subscribes to the shared server's `upgrade`
event on each instance's first HTTP request, and Node invokes **every**
`upgrade` listener for **every** upgrade. With N users active, one WebSocket
was proxied into all N containers at once — N `101 Switching Protocols`
responses written onto a single client socket, which breaks the connection (the
Terminal app stopped working this way) — and because that self-subscribed
listener runs outside Express, it performed **no authentication at all**,
making every provisioned user's container reachable by an unauthenticated
upgrade. Keep `ws: false` and let `attachUpgrade()` own the dispatch.
Regression cover: `tests/bastion/proxy-ws-upgrade-auth.test.ts`.

Bastion serves no WebSocket of its own (the admin log stream is SSE, i.e.
plain HTTP), so the single upgrade listener is deliberately a catch-all.

---

## User networks

Every user's container is on a Docker network of its own, `bos-user-<username>`
(`bastion/src/docker.ts`), whose only other member is the bastion. BOS has no
login of its own — behind the bastion it trusts what arrives — so when every
container shared `bos-net`, any user's container could drive any other's BOS:
`curl 'http://bos-bob:8090/api/fs?op=list&path=/'` from Alice's `run_command`
listed Bob's files, and writes and `/__supervisor/*` passed the same way.

- **What a container can reach:** the bastion, and the internet — the user
  network is an ordinary bridge (not `Internal`), so models, `npm` and
  `run_command` keep working. Docker isolates bridge networks from one another,
  so no other user's container. Keycloak and the voice services stay on
  `bos-net`, which no user container is on: a user's BOS can no longer reach
  `http://speaches:8082` or `http://omnivoice:7861` by name — point Settings →
  Voice at a published host port instead.
- **How the bastion reaches it:** the bastion joins every user's network
  (`ensureUserNetwork`), so Docker's DNS still resolves `bos-<username>`. It
  re-joins each one at startup, since a recreated bastion container starts on
  `bos-net` alone. The bastion must therefore run in a container (it finds its
  own by hostname, as `resolveOwnMountSource` does); outside one, creating a
  user's container fails saying so.
- **One start path:** every start of an existing container — login, restart and
  every re-provision — goes through `startUserContainer`, which puts the
  container on its own network and takes it off every other before starting
  it.
- **Migration:** a container an older bastion created is still on `bos-net`.
  `reconcileOnStartup` moves every container — running ones live — onto its own
  network when the bastion starts; a running container that cannot be moved is
  **stopped** rather than left reachable, and its next start goes through the
  one start path. The same move repairs a container whose network was
  recreated with a new id (Docker refuses to start one whose stored id is gone).
- **Only containers the Bastion created.** Every move, stop and eviction first
  checks that the container is one the Bastion made for that user: named
  `bos-<username>`, not the Bastion's own, with a Bastion env (`BOS_BASTION=1`,
  or `/app/data` for one older than the flag). A name is not enough — Compose
  names containers `<project>-<service>-N`, so under a project called `bos` the
  Bastion's own container is `bos-bastion-1`; anything else named `bos-*` is
  left alone (`listUserContainers`, `NotAUserContainerError`).
- **Cleanup:** removing a user's container (deprovision) removes their network.
- **Address pools.** Docker's default address pools hold about 30 bridge
  networks; past that, creating a user's network fails with *could not find an
  available, non-overlapping IPv4 address pool* and that user's provisioning
  fails naming it. Hosting more users needs smaller pools in
  `/etc/docker/daemon.json`, then a daemon restart:

  ```json
  { "default-address-pools": [{ "base": "10.200.0.0/16", "size": 24 }] }
  ```

  (256 networks of 254 addresses each — a user network needs two.)

Regression cover: `tests/bastion/user-network-isolation.test.ts` (against an
in-memory Docker, `tests/bastion/_fake-docker.ts`).

---

## What the Bastion forwards into a container

Everything inside a user's container — item plugins, services, the agent's
`run_command` — is code the Bastion does not control, so what it forwards there
is decided in ONE place, `prepareForContainer` in `bastion/src/proxy.ts`, for
HTTP (`routeToUser`) and WebSocket upgrades (`dispatchUpgrade`) alike:

- **The Bastion's own cookies are removed.** The browser sends every cookie for
  the Bastion's origin, and `bos_session` is the Bastion's session JWT — an
  admin's unlocks `/admin/*`, which drives the Docker socket. Forwarded as-is,
  code in the admin's container could read it off any request and replay it.
  `BASTION_COOKIES` (`bastion/src/bastion-cookies.ts`) names every cookie the
  Bastion sets; BOS's own cookies (`bos_pin`, an app's) pass. A test scans
  `bastion/src` and fails on a cookie the Bastion sets that the list does not
  name (`tests/bastion/proxy-strips-bastion-cookies.test.ts`).
- **`x-bos-username`** is asserted, replacing anything the client sent.
- **The container's Bastion proof** (`x-bos-bastion-proof`) is asserted,
  replacing anything the client sent — see below.
- **A request routed by a service secret** goes only to that service's own
  routes, re-addressed to the path as the container resolves it; anything else
  is refused `403` before forwarding (`confineToSecretScope`), and refused again
  by the container's door.

### The container's front door

BOS has no login of its own: behind the Bastion it treats a request with no
claim header as a trusted local call, and its same-origin guard passes anything
without `Sec-Fetch-Site`. That is sound only if what reaches it came through
the Bastion or from inside the container. Network isolation (above) keeps other
containers off it; the front door is the wall behind that.

- **The proof.** The Bastion gives each container a secret of its own at
  creation — `BOS_BASTION_PROOF` in its env, an HMAC of the username under
  `JWT_SECRET` (`bastion/src/bastion-proof.ts`), so it needs no store — and
  presents it on everything it sends there: proxied HTTP, upgrades, and its own
  health probes. One container's proof is worth nothing at another's door.
- **The door** is the Supervisor's public port, the one place the TCP peer is
  known (`tools/supervisor/lib/front-door.mjs`, asked first by
  `public-server.mjs` for requests and upgrades alike). Behind the Bastion it
  admits a request from **loopback** — recognised by the socket's peer address,
  never a header: BOS calling itself, worker-thread services, the image's
  `HEALTHCHECK` — or one carrying **this container's proof**; anything else is
  `403`. The proof header goes no further than the door. It then confines a
  secret-routed request (`x-bos-auth-scope: secret:<service>`) to its service's
  own routes, by the same `secretMayReach` the Bastion uses.
- **No way around it.** Behind the Bastion the Supervisor starts its own Next
  servers (base, previews) with `-H 127.0.0.1` (`listenArgs`, `proc.mjs`):
  Next listens on every interface by default, which would have let `:3000`
  bypass the door.
- **The contract is written once**, in `bastion/src/gateway-contract.cjs`: the
  header and env names, and `behindBastion` — read by the Bastion (tsc,
  `allowJs`), the Supervisor, and BOS (`src/lib/system/bastion.ts`).
- **Migration.** A container created before the proof has none in its env, and
  a container's env cannot change in place. Its door — once its source is
  updated to code that has one — admits loopback only and says why. Every start
  goes through `startUserContainer`, which **recreates** a container whose env
  does not carry the current proof (`src/` and `data/` are bind mounts and are
  kept); the Bastion stops every container when it shuts down, so after a
  deploy each user's container is recreated at their next login. Changing
  `JWT_SECRET` changes every proof the same way.

Regression cover: `tests/bastion/bastion-proof.test.ts` (the Bastion's half),
`tests/supervisor/front-door.test.mjs` and
`tests/supervisor/next-listens-on-loopback.test.mjs` (the container's).

---

## Volume layout

```
VOLUME_BASE/               (default: ./user-data on the host)
  .bos-src.git/             ←── the Bastion's bare mirror of /bos-src (read-only in
                                 every git sandbox at /bos-src; no user container mounts it)
  {username}/               ←── bind → /bos   (covers data/ + data-clones/)
    src/          ←── git clone of BOS source (bind → /app)
    data/         ←── BOS_DATA_DIR       (bind → /app/data)
                       …also reachable as /bos/data (BOS_CLONE_SOURCE)
    worktrees/    ←── BOS_WORKTREES      (bind → /worktrees)
    data-clones/  ←── BOS_DATA_CLONES = /bos/data-clones

Docker named volumes:
  bos-nm-{username}  ←── /app/node_modules (per user)
  bastion-data       ←── /data inside bastion (users.yml, sessions.json, keycloak-users.json,
                          instances.json, config.json, logs/<user>.log provisioning logs,
                          audit/login.log)
```

`worktrees/` and `data-clones/` sit outside `/app` so `chown -R /app` never walks
them (a worktree is a full source tree plus `node_modules`; a clone is a full copy
of `data/`). So nothing in the container hands them to `BOS_UID`: the Bastion makes
them in the user's root-owned directory and gives them to the container's account
before creating the container (`ensureContainerDir`, `bastion/src/user-files.ts`) —
`lchown`, never through a link (a link there is refused, naming it), and a failure
fails the start instead of leaving the Supervisor to hit `EACCES` on its first
preview. Regression cover: `tests/bastion/container-dirs-ownership.test.ts`.

> **Why the user's directory is bound a second time at `/bos`.** `link(2)`
> refuses to cross a mount even when both paths are on one filesystem. With
> `data/` and `data-clones/` bound separately, `cp -al /app/data /data-clones/…`
> failed with `EXDEV` on every file, the clone layer fell back to `cp -a`, and
> every preview clone was a full copy of the user's `data/` — 8.5 GB each, which
> is how a production host filled 155 GB. Two directories share a mount only if
> one mount covers both, so the covering parent is bound once at `/bos` and the
> Supervisor clones `/bos/data` → `/bos/data-clones`, one mount, real hardlinks.
>
> `BOS_DATA_DIR` stays `/app/data` on purpose: `installItemLink` writes
> `data/system/<id>` as an **absolute** symlink, so re-addressing the data dir
> would break every installed item in every existing container. Only the
> Supervisor's clone layer reads `BOS_CLONE_SOURCE`. See
> [DataFS](self-modification/data-isolation-datafs.md).

### The instance registry is a cache

`/data/instances.json` is written temp-then-rename and its write failures are
contained, not propagated: `reconcileOnStartup` rebuilds it from `docker ps` on
every boot, and its most frequent writer is `touchInstance` — a cosmetic
"last active" timestamp on every proxied request, coalesced to at most one write
per 5 s. A bare `writeFileSync` here once truncated the registry to zero bytes on
a full disk and served the resulting `EDQUOT` stack trace to every user on every
page. Failures are logged with their cause; see
`tests/bastion/instances-persist-atomic.test.ts`.

Reading it at start, only a missing file is "no registry yet". One that cannot be
read, is not JSON or is not a list of instances is logged with its cause, naming
the file, and the registry starts empty — deliberately not a start-up failure,
since everything in it is rebuilt from Docker by `reconcileOnStartup` (which then
persists a good one over it); see `tests/bastion/instances-registry-damaged.test.ts`.

### Settings: `config.json`

The portal's settings (`/data/config.json`: image, base ref, Keycloak client,
public URL…) are read strictly (`readPersistedConfig`, `bastion/src/config.ts`):
only a missing file is "no settings". A file that cannot be read, is not JSON or
is not an object stops start-up naming it, is a 500 on the settings page, and
fails a save — which is a read-merge-write of the file as it is,
temp-then-rename, so it never writes one field over the rest; see
`tests/bastion/persisted-config.test.ts`.

### The host path of `/user-data`

Docker resolves a bind mount's source on the host, so the Bastion asks Docker
where its own `/user-data` comes from (`resolveVolumeBaseHost`,
`bastion/src/docker.ts`), at start. Outside a container — no `/.dockerenv` or
`/run/.containerenv` — the configured default (`./user-data` from the working
directory) is the host path. In a container only Docker's answer will do: if the
Bastion's own container cannot be inspected (a Docker error, or a hostname that
is not its container id) or `/user-data` is not one of its mounts, the cause is
logged and every container creation fails naming it — never a placeholder path
bound into a user's container. Sign-in and the portal keep working; restart the
Bastion once the cause is fixed. See `tests/bastion/own-mount-source.test.ts`.

### Ownership of the data mount

The bastion creates `{username}/data/` as **root**; BOS inside the container runs as
`user` (uid `BOS_UID`, default 1000). `docker-entrypoint.sh` reconciles the two, and
the ordering is load-bearing:

1. `chown -R user:user /app/data` — **only when `/app/data`'s own owner differs from
   `BOS_UID`**. It is a cheap guard against re-walking a large data tree on every
   start, but it inspects the top directory alone: a root-owned directory *inside* an
   already-user-owned `data/` is invisible to it and never repaired.
2. The VFS block then creates `data/vfs/{workspace,Documents}` — still as root, i.e.
   *after* step 1 has been and gone. So it must chown **the `vfs/` root itself**, not
   just the leaves it symlinks. Leaving `vfs/` root-owned makes the container come up
   healthy with a VFS the BOS process cannot extend: `ensureVfs()` in `src/os/vfs.ts`
   fails with `EACCES ... mkdir '/app/data/vfs/Pictures'`, and every subsystem whose
   first act is a VFS write (the memory plugin's scheduler seeding, for one) dies with
   it. The chown is unconditional so an already-broken container self-repairs on its
   next start.

Anything else added to the entrypoint that creates a directory under the data mount as
root carries the same obligation. `tests/bastion/docker-entrypoint-vfs-ownership.test.ts`
enforces it by replaying the script's `mkdir`/`chown` sequence under shims.

**Root never follows a link the user planted.** `user` owns the data mount, so
anything BOS runs can replace `data/vfs` with `ln -s /etc data/vfs` and restart the
instance — and a plain `chown` follows its target, which once handed `/etc` to `user`
at the next start. `chown -R` (GNU, `-P` by default) does not follow the name it is
given, but it does resolve every directory *above* that name. So every directory the
entrypoint creates or chowns under the data mount is checked with `refuse_link`
first — at every level below the mount — and the single-level chown is `chown -h`.
A link there is a fatal misconfiguration: the container does not start, and its log
names the link (`tests/bastion/docker-entrypoint-symlinks.test.ts`). The recursive
chowns of `/app`, `/app/data` and `/app/node_modules` start at mount points the user
cannot replace, and rely on the host's default `fs.protected_hardlinks=1` so a user
cannot hard-link a file they do not own into their tree.

---

## Base serving mode (`BOS_BASE_DEV`)

Spawned user containers get `BOS_BASE_DEV=0` (`bastion/src/docker.ts`), so the
Supervisor **builds** base and serves it with `next start`. Do not set this to
`1` for a deployment. Measured on the same code and the same request load:

| | `next dev` | `next start` |
|---|---|---|
| RSS at boot | 2181 MB | 130 MB |
| Per API request | +0.78 MB | +0.054 MB |
| 4 min sustained load | 2.4 → 7.1 GB, no plateau | 198 → 249 MB, plateaued |

`next dev` keeps Turbopack's compiler resident and grows without bound; on a
16 GB host it reached a 15.8 GB peak and was OOM-killed by the kernel. Previews
have always run in production mode (`next build` + `next start` per worktree),
and the promote path for a production base is the stronger one — a health-gated
swap on the base port that restores the old base if the candidate doesn't come up.

The trade-offs are real: a cold container start and every promote now include a
`next build`, and edits made directly to the live checkout no longer hot-reload
onto base (go through a preview + promote instead). `STARTUP_TIMEOUT_MS` in
`bastion/src/lifecycle.ts` and the image's `HEALTHCHECK --start-period` are both
sized for that build.

### Bounding dev mode (local development)

`BOS_BASE_DEV=1` is still the right mode for local work (`run-dev-supervisor.sh`).
There, the Supervisor caps the dev server's heap:

| Env var | Default | Effect |
|---|---|---|
| `BOS_DEV_MAX_OLD_SPACE_MB` | `2048` | `--max-old-space-size` for the dev base; `0` disables the cap |

At the cap, Next's own dev memory guard fires (`⚠ Server is approaching the used
memory threshold, restarting…`) and recycles the server gracefully rather than
growing until the kernel kills it. Two measured caveats: this bounds the **heap**,
not total RSS — about half the footprint is outside V8's old space, so expect RSS
≈ 2× the cap — and it is a **bound, not a fix**. What retains memory per-request
in dev is still unexplained; production mode does not exhibit it.

---

## System Monitor

`/app/admin` → **System Monitor** is the first tab, and `GET /admin/monitor`
(admin-only) is the same data as JSON. It exists because "the container is
running" says nothing about whether BOS works: the Supervisor is PID 1 inside
each container, so it survives the death of the base Next.js server — a
container reported `Up` for 10 hours on 2026-07-29 while BOS inside it was dead.

What it shows, and why each field is there:

| Field | Answers |
|---|---|
| `serving` vs container `status` | Is BOS actually responding, or just "Up"? |
| Docker `Healthcheck` verdict | The image's own `HEALTHCHECK` probes `/__supervisor/health` |
| Base **mode** (dev / production / reused) | Dev mode in production is what caused the OOM — flagged in red |
| Base process alive + pid | Distinguishes "supervisor up, base dead" from "container down" |
| **Base restarts** | Makes a crash-restart loop visible instead of letting supervision hide it |
| **Last base exit** (code **and signal**) | A SIGKILL, or a code-0 exit from a serving process, means an OOM kill. `next dev` exits 0 when its child is OOM-killed, which masked the original outage |
| Memory used / peak / limit | Headroom; `limit: none` warns that one tenant can take the host down |
| **OOM kills** (cgroup `oom_kill`) | Proves the kernel reaped something. `oom: 0` alongside it means the HOST ran out, not the container's own limit |
| Host total memory + per-container usage | Whether the box as a whole is near the edge |

The bastion also re-checks every instance every 30 s in the background, so an
instance that stops serving flips to `unhealthy` (distinct from `stopped`) in the
Containers tab and is logged as a transition rather than silently ignored.

---

## Re-provisioning

Users can self-service from `/app/account`. Admins can use `/app/admin`.

| Operation | What it does |
|---|---|
| `restart` | Stop + start the container |
| `pull-and-update-src` | `git fetch` + **merge** in `src/`, clear `.next/`, restart — **keeps** your local commits |
| `update-src` | `git fetch` + **`reset --hard`** in `src/`, clear `.next/`, restart — **discards** your local commits |
| `rebuild-nm` | Remove the container, then wipe its `node_modules` volume (Docker refuses to remove a volume a container still mounts), recreate both and start (npm install on startup); `src/` and `data/` are kept |
| `reset-data` | Wipe `data/`, restart |
| `full` | Full deprovision + reprovision (destroys everything, requires confirm) |

### Two ways to update the source

`src/` is a real working checkout, not a read-only mirror: the Supervisor commits
candidates there, and a **promote lands a commit on the base branch in that very
checkout**. So the choice matters.

- **`pull-and-update-src`** — fetch, then fast-forward if possible, otherwise
  merge. Local commits survive. Every failure path is a no-op: it refuses up-front
  if the tree is dirty (naming the files; `package-lock.json` churn is exempt),
  checks out an *existing* local branch rather than `checkout -B`, and on conflict
  runs `merge --abort` so `HEAD` and the working tree are left exactly as they were.
- **`update-src`** — fetch, then `reset --hard FETCH_HEAD`. The checkout ends up
  byte-identical to the remote, and **any local commits are gone**. Right when you
  want a known-good state; wrong when the user has work in there.

Both clear `.next/` afterwards — `reset --hard` preserves gitignored directories,
and a stale Turbopack cache from the previous installation makes certain API routes
fail after an update — then restart. There is no chown: every git command (and the
`.next/` removal) runs in the user's git sandbox as the container's account, so
nothing it writes is root's (see "The Bastion is root" below).

Implemented as one function with a `mode` parameter (`reprovisionUpdateSrc(user, cfg, "reset" | "pull")`)
so the shared work — credential resolution, stopping the container, fetching,
cache clearing, restart — cannot drift between the two.

The git half of `pull` — refuse a dirty tree, fast-forward, else merge, else abort
and refuse — is `integrateByPull` in `bastion/src/source-git.ts`, apart from the
Docker work so it runs against real repositories in `tests/bastion/source-git.test.ts`.
It asks git whether a fast-forward is *possible* (`merge-base --is-ancestor`)
instead of reading any failure of `merge --ff-only` as divergence, which once
reported a held `index.lock` as a merge conflict; and it says the checkout was
left untouched only after `merge --abort` succeeded.

### Which source an update uses

One rule, `resolveUpdateSource` in `bastion/src/update-source.ts`, read by both the
update (`reprovisionUpdateSrc`) and the account page (`GET /account/update-source-config`):

1. a saved choice — `data/bos-update-source.json`, written by the page's
   **Save configuration** and removed by choosing **Automatic** (`remote: null`);
2. otherwise the remote registered for `bos-src` in `data/config/git-remotes.json`
   (`origin` if there are several), on its `defaultBranch` — the remote Settings →
   Repositories → Pull uses, so the two agree by default;
3. otherwise `bos-default` on `bosBaseRef`.

It used to be two rules: the update followed 1–3 while the page answered
`bos-default` whenever nothing was saved, so the page showed the deployment
checkout selected and **Save configuration** pinned the instance to it. A pinned
instance updates only as far as the server's last redeploy, and the in-app Pull
then brings in everything pushed since. A damaged preference or remotes file is
an error naming the file, never the default (`tests/bastion/update-source.test.ts`).

### The Bastion is root; a user's files are the user's

The Bastion runs as root (it holds the Docker socket — root on the host), and
everything under `{username}/` is writable by that user's BOS — and by every agent
and command BOS runs. So the Bastion treats a user's tree as hostile input:

- **git never runs in the Bastion on a user's checkout.** git obeys the repository's
  own `.git/config` — `core.fsmonitor`, hooks, filter drivers, `core.sshCommand`,
  credential helpers, `include.path`, `core.worktree` — and no set of `-c` overrides
  closes all of them. With `safe.directory '*'` and git run as root in `src/`, one
  `git config core.fsmonitor '<anything>'` from inside BOS and one click on "Update
  source" ran `<anything>` as root beside the Docker socket. Every git command on a
  user's checkout — the provisioning clone, the validity check, the update's remote
  edits, fetch, reset/checkout/merge, and the `.next/` removal — now runs in a
  **git sandbox** (`bastion/src/user-sandbox.ts`, `withUserSandbox`): a one-shot
  container of the user's image (`bosImage`), named `bastion-git-<user>-<hex>`
  (never `bos-*`, which the registry adopts), with
  - `User: BOS_UID:BOS_GID` and its own `Entrypoint` (`sleep`) — the image's
    entrypoint runs as root, so it is never used here; `CapDrop: ALL`,
    `no-new-privileges` (the image's sudo rule is dead), a read-only root
    filesystem with a tmpfs `/tmp` as `HOME`;
  - exactly two binds: the user's `src/` at `/app`, and the Bastion's **mirror** of
    the deployment checkout, read-only, at `bosRepoPath` (`/bos-src`) — the path
    every checkout's `bos-default` remote names;
  - the user's own network (`bos-user-<user>`, [User networks](#user-networks)),
    as the user's own container has — it can fetch remotes, and reaches no other
    user's container nor anything on `bos-net`;
  - `AutoRemove` and a 2-hour `sleep`, so one a crashed Bastion never removed goes
    by itself; each command has a 10-minute limit (a timed-out one kills the sandbox).

  Whatever a checkout's config makes git run, it runs there, as the user, over files
  the user already owns. It is a separate container, not `docker exec` into the
  user's own: an update stops that container first, and the account's single
  **Update source** command can also run when BrowserOS will not start. It merges
  (does not hard-reset); the account response reports the selected remote, branch,
  fetched tip and resulting checkout, not readiness of the new build.
  `tests/bastion/user-git-sandbox.test.ts` drives
  the update and provisioning through a fake Docker daemon that executes each
  sandboxed command locally, with a planted `core.fsmonitor` recording who ran it.
- **The mirror, not the deployment checkout.** Dokploy clones `/bos-src` with an
  OAuth token in `remote.origin.url`, and its tree holds whatever the platform wrote
  there, so it is never mounted into a sandbox. `bastion/src/source-mirror.ts` keeps
  `{VOLUME_BASE}/.bos-src.git`, a bare `git clone --mirror` of it (refs and objects,
  its own config), refreshed (`fetch --prune --update-shallow`, deepened once the
  checkout has history) before every sandbox; git on it and on `/bos-src` runs in
  the Bastion, which owns both. Because the mirror is root's, the sandbox's own
  global config marks `bosRepoPath` `safe.directory` (a `-c` setting does not reach
  a local fetch's `upload-pack`). The Bastion image trusts only `/bos-src`
  (`safe.directory /bos-src`, for a checkout the operator's account owns); if you
  set `BOS_REPO_PATH` elsewhere to a checkout root does not own, add that path too.
- **The fetch credential** is an inline `credential.helper=!f() { … }; f` with the
  token in the git process's environment only — never on a command line, never in a
  file. The Bastion used to write and `chmod` a helper script in the user's
  `data/.git-cred/` as root, following any link there, and git then ran it as root.

- **Files it reads or writes in `data/`** — the credential key and store
  (`secrets-reader.ts`), `git-remotes.json` and `bos-update-source.json`
  (`update-source.ts`) — go through `bastion/src/user-files.ts`. Every directory
  below `data/` is opened `O_NOFOLLOW` and the next name resolved inside that open
  directory (`/proc/self/fd/<fd>/<name>`, the `openat` Node lacks), so a link
  anywhere — `data/integrations` → another user's, say, whose token the update
  would then have sent to a remote of the linker's choosing — is an error naming
  it, never followed. A write is a fresh, randomly named temp file created
  `O_EXCL|O_NOFOLLOW`, handed to the container's account (`BOS_UID`/`BOS_GID`)
  before its first byte, then renamed into place. The OAuth refresh during an
  update therefore leaves `secrets.json` the container account's, `0600` — written
  as root, BOS could no longer read its own secrets
  (`tests/bastion/user-data-no-follow.test.ts`).
- A damaged key or store is an error naming the file, as in BOS's own
  `SecretsStore`: read as "no store", the update reported "no credential" and the
  refresh wrote its one entry over every credential the user had.

### The source checkout must have history (the shallow-clone trap)

With no remote of their own, per-user clones fetch from **the deployment's own
checkout**, not from GitHub/GitLab:

```
data/user-marketplaces/... irrelevant here
{VOLUME_BASE}/{user}/src   remote "bos-default"  ->  /bos-src
/bos-src                   bind mount of the platform's working copy
                           (Dokploy: /etc/dokploy/compose/<app>/code)
                           — in a git sandbox, /bos-src is the Bastion's mirror of it,
                           {VOLUME_BASE}/.bos-src.git, which is as shallow as it is
```

If that checkout is **shallow**, every source update breaks:

```
git -C /user-data/alex/src fetch bos-default claude
  error: Could not read 22bb6ce91…
  fatal: revision walk setup failed
  error: /bos-src did not send all necessary objects
```

A shallow remote has no connecting history to send, and no merge base to offer.
Both buttons fail — this is not specific to `pull-and-update-src`.

**Dokploy makes this the default state.** It clones with `--depth 1
--single-branch` *and deletes and re-clones `code/` on every redeployment*. There
is no clone-depth setting to change, and a manual `git fetch --unshallow` in
`code/` is wiped by the next deploy. Observed on a real deployment:

```
/bos-src   is-shallow: true   rev-list --count HEAD: 1
.git/config  remote.origin.fetch = +refs/heads/claude:refs/remotes/origin/claude
.git/logs/HEAD contains exactly one "clone:" line   ← re-cloned every deploy
```

**So the repair runs automatically, at bastion startup**
(`ensureSourceRepoHasHistory` in `bastion/src/provision.ts`, awaited from
`index.ts` before the server accepts traffic):

- if `bosRepoPath` is shallow and has a remote → `git fetch --unshallow`
- idempotent — a complete repo short-circuits, and git's own
  `--unshallow on a complete repository does not make sense` is treated as success
- never fatal — an unreachable remote degrades, it does not stop the bastion
- awaited, so a user cannot start a source update that races it

`pull-and-update-src` additionally tries to deepen the **user's** clone, because a
clone taken from a shallow source is itself shallow.

When history genuinely cannot be obtained:

| Mode | Behaviour |
|---|---|
| `update-src` | fetches with `--depth=1` — no history walk, so it works. Applied **only** when the clone is already shallow; passing `--depth=1` to a full clone would truncate real history |
| `pull-and-update-src` | refuses, saying the source is shallow and there is no merge base |

### The same trap hits Settings → Versions → Push

The per-remote **Push** button (`src/app/api/git-remotes/route.ts`, case
`"push"`) operates on this exact checkout, so a shallow re-clone can reject an
otherwise-fine push as non-fast-forward: git has no connecting history to
prove the local branch descends from the remote's.

The route now recovers automatically instead of just reporting the error —
mirroring what **Pull** (`case "fetch"`) already did for the same situation:

1. If the repo is shallow (`isShallowRepo`), `unshallowRepo` runs `git fetch
   --unshallow <remote>` against the *target* remote before anything else —
   the same technique as `ensureSourceRepoHasHistory` above, just scoped to
   whichever remote the push failed against (which may not be `bos-default`).
2. Fetch the branch and recompute the merge-base. No shared history →
   `unrelatedHistory: true` (same shape Pull returns; the UI offers "Adopt").
3. Shared history but diverged → try `rebaseOntoRemote`, then retry the push
   once. A clean rebase makes the retry a plain fast-forward.
4. Rebase conflicts → `rebaseConflict: true` (same shape Pull returns; the UI
   offers "Force push").

An auth failure short-circuits this (no point re-fetching), and an explicit
force-push (`force: true`) skips it entirely — force-with-lease either
succeeds or fails outright.

Two operational notes from the field:

- The platform may **modify files in the deploy checkout** — `docker-compose.yml`
  was found dirty on the server, which means the running compose is not
  necessarily byte-identical to what you committed.
- Dokploy embeds an OAuth token directly in `remote.origin.url`
  (`https://oauth2:<token>@…`), readable by anything that can exec into the
  bastion. Consider a deploy key instead.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `JWT_SECRET` | — | **Required.** Signs session cookies (a cookie is valid only while its session is also in `/data/sessions.json`). |
| `AUTH_PROVIDER` | `simple` | `simple` or `keycloak` |
| `BOS_IMAGE` | `browseros:latest` | Docker image for user containers |
| `BOS_BASE_REF` | `main` | Git ref to clone for new users' `src/` |
| `BASTION_PORT` | `80` | Host port for the bastion |
| `PUBLIC_URL` | `http://localhost` | Public URL (OIDC callback, the first-run setup link; an `https://` URL makes every cookie `Secure`) |
| `VOLUME_BASE` | `./user-data` | Host path for per-user volumes |
| `MAX_CONCURRENT_INSTANCES` | `50` | Max simultaneous running containers |
| `KEYCLOAK_ISSUER` | — | OIDC issuer URL |
| `KEYCLOAK_CLIENT_ID` | — | OIDC client ID |
| `KEYCLOAK_CLIENT_SECRET` | — | OIDC client secret |
| `KEYCLOAK_USERNAME_CLAIM` | `preferred_username` | JWT claim for BOS username |
| `KEYCLOAK_ADMIN_ROLE` | `bos-admin` | Keycloak role that grants admin access |

---

## Host requirement: the shared-mime-info database

BOS asks one resolver (`src/lib/mime/`) what type a file is, and the resolver reads
the host's **shared-mime-info** database — the compiled `globs2`, `subclasses`,
`aliases` and `magic` files in `/usr/share/mime` (or `$XDG_DATA_DIRS/mime`; override
with `BOS_MIME_DIR`). BOS keeps no table of file types of its own, so a host
without the database does not start: the `mime-database` boot step fails naming the
package (`apt install shared-mime-info`). The Docker image installs it; a bare-metal
`npm run dev` host needs it too. The package is GPL-2 *data*, read from the OS at
runtime, not shipped in BOS.

---

## Development

```bash
# Run bastion in dev mode (hot-reload via ts-node-dev)
docker compose -f docker-compose.yml -f docker-compose.dev.yml up bastion

# Or run the bastion locally (requires Docker socket access):
cd bastion && JWT_SECRET=dev npm run dev

# Run the Vite UI dev server separately:
cd bastion/ui && npm install && npm run dev
# then visit http://localhost:5173/app/
```
