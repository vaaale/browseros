// Keycloak sign-in: PKCE, state and nonce must each actually protect something.
//   npm run test:unit -- tests/bastion/keycloak-login-flow.test.ts
//
// The PKCE code_verifier WAS the state:
//
//   // auth/keycloak.ts
//   state, code_challenge: generators.codeChallenge(state), …        // login URL
//   await client.callback(redirectUri, params, { state, code_verifier: state });
//
// and the state travels to Keycloak — and back — in the URL, so anyone who
// saw the login URL or the callback URL (a log, a Referer, a proxy) held the
// verifier, which is exactly what PKCE exists to keep secret. The state came
// from `Math.random().toString(36).slice(2)` (routers/auth.ts) — not a
// cryptographic source, ~11 characters — and there was no nonce, so an ID
// token was not bound to the login that asked for it. Nothing made a state
// single-use: the same callback could be replayed for as long as the cookie
// lived.
//
// Now each login attempt gets its own crypto-random state, nonce and
// code_verifier; the verifier and nonce stay in the Bastion's memory, bound
// to the state, which is single-use and lives five minutes. The ID token
// must carry the attempt's nonce.
//
// Keycloak is a stub on loopback (discovery, JWKS, token endpoint) — the
// Bastion's real openid-client talks to it exactly as to a real realm.
//
// The last test covers the other half of a Keycloak sign-in: the session it
// starts must be accepted on later requests, which re-read the user from the
// Bastion's user store (session-authority.test.ts) — under Keycloak, the
// record of users Keycloak signed in.

import { test, expect } from "@playwright/test";
import http from "node:http";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { KeycloakProvider } from "../../bastion/src/auth/keycloak";
import type { Config } from "../../bastion/src/config";
import { startBastion, sessionPair, type Bastion } from "./_bastion-harness";

const CLIENT_ID = "bos-bastion";

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

interface Authorization { nonce: string | null; codeChallenge: string; username: string; roles: string[] }

interface StubIdp {
  issuer: string;
  /** What the Bastion sent to the token endpoint, per exchange. */
  exchanges: { code: string; codeVerifier: string | null }[];
  /** Register what a code stands for, as Keycloak would after the user signs in. */
  authorize: (code: string, a: Authorization) => void;
  /** Make the next ID token carry this nonce instead of the requested one (`null` = none). */
  overrideNonce: (nonce: string | null | undefined) => void;
  close: () => Promise<void>;
}

async function startStubIdp(): Promise<StubIdp> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, Authorization>();
  const exchanges: StubIdp["exchanges"] = [];
  let nonceOverride: string | null | undefined;
  let issuer = "";

  const signIdToken = (claims: Record<string, unknown>): string => {
    const input = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }))}.${b64url(JSON.stringify(claims))}`;
    return `${input}.${b64url(createSign("RSA-SHA256").update(input).sign(privateKey))}`;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      json(200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        jwks_uri: `${issuer}/protocol/openid-connect/certs`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
      return;
    }
    if (url.pathname.endsWith("/certs")) { json(200, { keys: [jwk] }); return; }
    if (url.pathname.endsWith("/token") && req.method === "POST") {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const code = form.get("code") ?? "";
        const codeVerifier = form.get("code_verifier");
        exchanges.push({ code, codeVerifier });
        const a = codes.get(code);
        // Keycloak's own PKCE check: the verifier must hash to the challenge.
        if (!a || !codeVerifier || b64url(createHash("sha256").update(codeVerifier).digest()) !== a.codeChallenge) {
          json(400, { error: "invalid_grant" });
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        const nonce = nonceOverride !== undefined ? nonceOverride : a.nonce;
        const claims: Record<string, unknown> = {
          iss: issuer, aud: CLIENT_ID, sub: `sub-${a.username}`, iat: now, exp: now + 300,
          preferred_username: a.username, realm_access: { roles: a.roles },
        };
        if (nonce !== null) claims.nonce = nonce;
        json(200, { access_token: "stub-access-token", token_type: "Bearer", expires_in: 300, id_token: signIdToken(claims) });
      });
      return;
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/bos`;
  return {
    issuer,
    exchanges,
    authorize: (code, a) => { codes.set(code, a); },
    overrideNonce: (n) => { nonceOverride = n; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

interface LoginStart { state: string; nonce: string | null; codeChallenge: string; stateCookie: string }

/** GET /auth/keycloak as a browser would, and read what it sent to Keycloak. */
async function beginLogin(b: Bastion): Promise<LoginStart> {
  const r = await b.request("GET", "/auth/keycloak");
  expect(r.status).toBe(302);
  const to = new URL(r.location!);
  const stateCookie = r.setCookie.find((c) => c.startsWith("oidc_state="));
  expect(stateCookie).toBeTruthy();
  return {
    state: to.searchParams.get("state") ?? "",
    nonce: to.searchParams.get("nonce"),
    codeChallenge: to.searchParams.get("code_challenge") ?? "",
    stateCookie: stateCookie!.split(";")[0],
  };
}

async function callback(b: Bastion, start: LoginStart, code: string): Promise<{ session: string | null; location: string | null }> {
  const r = await b.request("GET", `/auth/callback?code=${code}&state=${encodeURIComponent(start.state)}`, { cookie: start.stateCookie });
  return { session: sessionPair(r.setCookie), location: r.location };
}

let idp: StubIdp;
let b: Bastion;
let clock: number;

test.beforeEach(async () => {
  idp = await startStubIdp();
  clock = Date.now();
  b = await startBastion({
    cfg: { authProvider: "keycloak", keycloakIssuer: idp.issuer, keycloakClientId: CLIENT_ID, keycloakClientSecret: "stub-secret" } as Partial<Config>,
    provider: (cfg) => new KeycloakProvider(cfg, { now: () => clock }),
  });
});
test.afterEach(async () => {
  await b.close();
  await idp.close();
});

test("the PKCE verifier is a secret of its own — never the state that travels in the URL", async () => {
  const start = await beginLogin(b);
  idp.authorize("code-1", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "alice", roles: [] });
  const { session } = await callback(b, start, "code-1");
  expect(session).not.toBeNull();

  const [exchange] = idp.exchanges;
  expect(exchange.codeVerifier).toBeTruthy();
  expect(exchange.codeVerifier).not.toBe(start.state);
  expect(exchange.codeVerifier!.length).toBeGreaterThanOrEqual(43); // RFC 7636: 43–128 chars
});

test("state and nonce are long random values, fresh for every attempt", async () => {
  const one = await beginLogin(b);
  const two = await beginLogin(b);
  for (const s of [one, two]) {
    expect(s.state).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(s.nonce).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  }
  expect(one.state).not.toBe(two.state);
  expect(one.nonce).not.toBe(two.nonce);
  expect(one.codeChallenge).not.toBe(two.codeChallenge);
});

test("an ID token without this attempt's nonce is refused", async () => {
  for (const [code, nonce] of [["code-none", null], ["code-other", "some-other-login-nonce"]] as const) {
    const start = await beginLogin(b);
    idp.authorize(code, { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "alice", roles: [] });
    idp.overrideNonce(nonce);
    const { session, location } = await callback(b, start, code);
    expect(session).toBeNull();
    expect(location).toBe("/app/login?error=auth_failed");
  }
});

test("a state is single-use: replaying a callback signs nobody in", async () => {
  const start = await beginLogin(b);
  idp.authorize("code-replay", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "alice", roles: [] });
  expect((await callback(b, start, "code-replay")).session).not.toBeNull();
  const replay = await callback(b, start, "code-replay");
  expect(replay.session).toBeNull();
  expect(replay.location).toBe("/app/login?error=auth_failed");
});

test("a state expires after five minutes", async () => {
  const start = await beginLogin(b);
  idp.authorize("code-late", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "alice", roles: [] });
  clock += 5 * 60_000 + 1;
  expect((await callback(b, start, "code-late")).session).toBeNull();
});

test("a callback whose state is not the browser's own is refused", async () => {
  const mine = await beginLogin(b);
  const theirs = await beginLogin(b);
  idp.authorize("code-csrf", { nonce: theirs.nonce, codeChallenge: theirs.codeChallenge, username: "mallory", roles: [] });
  // The victim's browser carries ITS state cookie; the attacker's callback URL carries theirs.
  const r = await b.request("GET", `/auth/callback?code=code-csrf&state=${encodeURIComponent(theirs.state)}`, { cookie: mine.stateCookie });
  expect(sessionPair(r.setCookie)).toBeNull();
  expect(r.location).toBe("/app/login?error=auth_failed");
  // The victim's own attempt was consumed by that callback: it cannot be completed later either.
  idp.authorize("code-mine", { nonce: mine.nonce, codeChallenge: mine.codeChallenge, username: "alice", roles: [] });
  expect((await callback(b, mine, "code-mine")).session).toBeNull();
});

test("the admin role comes from the realm role in the ID token", async () => {
  const start = await beginLogin(b);
  idp.authorize("code-admin", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "root", roles: ["bos-admin"] });
  const { session } = await callback(b, start, "code-admin");
  expect(session).not.toBeNull();
  const me = await b.request("GET", "/account/me", { cookie: session! });
  expect(me.body).toEqual({ username: "root", isAdmin: true });
});

test("a Keycloak user stays known across a Bastion restart — and only one Keycloak signed in is", async () => {
  // Under Keycloak the Bastion has no users file: the users Keycloak signed in
  // (keycloak-users.json) are its user store, which sessions re-read on every
  // request and which lifecycle asks before starting an instance.
  const start = await beginLogin(b);
  idp.authorize("code-restart", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "alice", roles: [] });
  const { session } = await callback(b, start, "code-restart");
  expect(session).not.toBeNull();

  const cfg = b.cfg;
  await b.close();
  b = await startBastion({ dataDir: b.dataDir, cfg, provider: (c) => new KeycloakProvider(c, { now: () => clock }) });
  expect((await b.request("GET", "/account/me", { cookie: session! })).body).toEqual({ username: "alice", isAdmin: false });
  expect(await b.provider.getUser("alice")).toEqual({ username: "alice", isAdmin: false });
  expect(await b.provider.getUser("never-signed-in")).toBeNull();
});

// ── keycloak-users.json is the user store: removing an entry cuts a user off ──
//
// deployment.md said: "To cut a Keycloak user off at once, end their Keycloak
// session and remove their entry from keycloak-users.json." It did not. The
// provider read the file once, in its constructor, and answered every later
// question from that copy:
//
//   // auth/keycloak.ts
//   this.users = readKeycloakUsers(this.usersFile);           // constructor
//   const users = { ...this.users, [user.username]: … };      // recordSignIn
//   writeFileAtomicSync(this.usersFile, …); this.users = users;
//   async getUser(username) { … this.users[username] … }
//
// So a removed user kept their session until the Bastion restarted — and the
// next sign-in by ANYONE before that wrote the stale copy back over the
// operator's edit, restoring the removed entry for good.

const usersFile = () => path.join(b.dataDir, "keycloak-users.json");
const readUsersFile = async () =>
  JSON.parse(await fs.readFile(usersFile(), "utf8")) as { version: 1; users: Record<string, { isAdmin: boolean; lastSignIn: string }> };

let signIns = 0;

/** A complete Keycloak sign-in as `username`; the session cookie it set. */
async function signIn(username: string, roles: string[] = []): Promise<string> {
  const start = await beginLogin(b);
  const code = `code-${username}-${++signIns}`;
  idp.authorize(code, { nonce: start.nonce, codeChallenge: start.codeChallenge, username, roles });
  const { session } = await callback(b, start, code);
  expect(session, `sign-in as ${username}`).not.toBeNull();
  return session!;
}

/** The operator removing a user's entry by hand. */
async function removeEntryByHand(username: string): Promise<void> {
  const file = await readUsersFile();
  delete file.users[username];
  await fs.writeFile(usersFile(), JSON.stringify(file, null, 2));
}

const me = (cookie: string) => b.request("GET", "/account/me", { cookie });

test("removing a Keycloak user's entry from keycloak-users.json ends their session on their next request", async () => {
  const alice = await signIn("alice");
  const bob = await signIn("bob");
  expect((await me(alice)).status).toBe(200);

  await removeEntryByHand("alice");

  expect((await me(alice)).status).toBe(401);
  expect((await me(bob)).body).toEqual({ username: "bob", isAdmin: false });
  expect(await b.provider.getUser("alice")).toBeNull();

  // The session itself ended — putting the entry back does not revive the cookie.
  const file = await readUsersFile();
  file.users.alice = { isAdmin: false, lastSignIn: new Date(clock).toISOString() };
  await fs.writeFile(usersFile(), JSON.stringify(file, null, 2));
  expect((await me(alice)).status).toBe(401);
});

test("another user's sign-in does not write a removed entry back", async () => {
  const alice = await signIn("alice");
  await removeEntryByHand("alice");

  await signIn("bob");

  expect(Object.keys((await readUsersFile()).users).sort()).toEqual(["bob"]);
  expect((await me(alice)).status).toBe(401);
});

test("a sign-in keeps every entry the operator wrote since the Bastion started", async () => {
  await signIn("alice");
  // An entry added by hand (say, restored from a backup) after the Bastion read the file.
  const file = await readUsersFile();
  file.users.carol = { isAdmin: false, lastSignIn: "2026-01-01T00:00:00.000Z" };
  await fs.writeFile(usersFile(), JSON.stringify(file, null, 2));

  await signIn("bob");

  expect(Object.keys((await readUsersFile()).users).sort()).toEqual(["alice", "bob", "carol"]);
});

test("a damaged keycloak-users.json is an error naming it — never 'no users', and never overwritten", async () => {
  const alice = await signIn("alice");
  const good = await fs.readFile(usersFile(), "utf8");
  await fs.writeFile(usersFile(), "{ not json");

  // Not 401: read as "nobody exists", damage would end every session there is.
  expect((await me(alice)).status).toBe(500);
  await expect(b.provider.getUser("alice")).rejects.toThrow(usersFile());

  // A sign-in while it is damaged is refused and leaves the file as it is.
  const start = await beginLogin(b);
  idp.authorize("code-damaged", { nonce: start.nonce, codeChallenge: start.codeChallenge, username: "bob", roles: [] });
  expect((await callback(b, start, "code-damaged")).session).toBeNull();
  expect(await fs.readFile(usersFile(), "utf8")).toBe("{ not json");

  // Repaired, alice's session was never ended.
  await fs.writeFile(usersFile(), good);
  expect((await me(alice)).status).toBe(200);
});
