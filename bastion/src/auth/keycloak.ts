import fs from "fs";
import path from "path";
import { Issuer, generators, errors } from "openid-client";
import type { Client, CallbackParamsType } from "openid-client";
import type { Config } from "../config";
import type { AuthProvider, UserRecord } from "./index";
import { writeFileAtomicSync } from "../atomic-write";

/** How long a login attempt may take between leaving for Keycloak and coming back. */
export const LOGIN_ATTEMPT_TTL_MS = 5 * 60_000;
/** Pending attempts are held in memory; an unauthenticated flood of
 *  `/auth/keycloak` must not grow that without bound. */
const MAX_PENDING_ATTEMPTS = 10_000;

/** One sign-in in flight. The verifier and nonce never leave the Bastion
 *  until the token exchange: the state is what travels in URLs, so it must
 *  not be — or derive — either of them. */
interface LoginAttempt {
  codeVerifier: string;
  nonce: string;
  startedAt: number;
}

/** `<dataDir>/keycloak-users.json`: every user Keycloak has signed in, with
 *  the admin flag its last ID token gave them. */
interface KeycloakUsersFile {
  version: 1;
  users: Record<string, { isAdmin: boolean; lastSignIn: string }>;
}

/** Read keycloak-users.json strictly, every time it is asked: it is the
 *  Bastion's user store under Keycloak, and the operator's one way to cut a
 *  user off (remove their entry) or restore one. `{}` means only one thing:
 *  the file does not exist yet (nobody has signed in). Anything else that
 *  stops it being read — permissions, a disk error, JSON that does not parse,
 *  a shape that is not a version-1 record — throws an error naming the file.
 *  Reading those as "no users" would end every session on a damaged file, and
 *  the next sign-in would replace the record with its one user. */
function readKeycloakUsers(file: string): KeycloakUsersFile["users"] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read the Keycloak user record ${file}: ${(err as Error).message}`, { cause: err });
  }
  let parsed: KeycloakUsersFile;
  try {
    parsed = JSON.parse(raw) as KeycloakUsersFile;
  } catch (err) {
    throw new Error(`The Keycloak user record ${file} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  if (parsed?.version !== 1 || !parsed.users || typeof parsed.users !== "object" || Array.isArray(parsed.users)) {
    throw new Error(`The Keycloak user record ${file} is not a version-1 record`);
  }
  for (const [name, entry] of Object.entries(parsed.users)) {
    if (!entry || typeof entry !== "object" || typeof entry.isAdmin !== "boolean" || typeof entry.lastSignIn !== "string") {
      throw new Error(`The Keycloak user record ${file} has an invalid entry for "${name}" (needs isAdmin and lastSignIn)`);
    }
  }
  return parsed.users;
}

export class KeycloakProvider implements AuthProvider {
  private cfg: Config;
  private _client: Client | null = null;
  private attempts = new Map<string, LoginAttempt>();
  private now: () => number;
  /** The user store under Keycloak. Never cached: every question reads the
   *  file, so an operator's edit is in force on the next request. */
  private usersFile: string;

  /** Throws if the Keycloak user record exists but cannot be read — a startup
   *  error the Bastion refuses to start with. */
  constructor(cfg: Config, opts: { now?: () => number } = {}) {
    this.cfg = cfg;
    this.now = opts.now ?? Date.now;
    this.usersFile = path.join(cfg.dataDir, "keycloak-users.json");
    readKeycloakUsers(this.usersFile);
  }

  /** Remember who Keycloak signed in, and as what. This record is the
   *  Bastion's user store under Keycloak: sessions re-read it on every
   *  request and lifecycle starts instances only for names in it. The IdP
   *  owns users and roles and the Bastion holds no admin-API credential, so a
   *  role or account change made in Keycloak reaches it at the user's next
   *  sign-in.
   *
   *  Read-merge-write against the file itself, never a copy held since start,
   *  so an entry the operator removed (or added) by hand stays removed (or
   *  added); a damaged file fails the sign-in instead of being replaced.
   *  Synchronous from read to rename: no other sign-in interleaves. */
  private recordSignIn(user: UserRecord): void {
    const users = readKeycloakUsers(this.usersFile);
    users[user.username] = { isAdmin: user.isAdmin, lastSignIn: new Date(this.now()).toISOString() };
    const data: KeycloakUsersFile = { version: 1, users };
    writeFileAtomicSync(this.usersFile, JSON.stringify(data, null, 2));
  }

  private async client(): Promise<Client> {
    if (this._client) return this._client;
    const issuer = await Issuer.discover(this.cfg.keycloakIssuer);
    this._client = new issuer.Client({
      client_id: this.cfg.keycloakClientId,
      client_secret: this.cfg.keycloakClientSecret,
      response_types: ["code"],
    });
    return this._client;
  }

  private pruneExpired(): void {
    const cutoff = this.now() - LOGIN_ATTEMPT_TTL_MS;
    for (const [state, a] of this.attempts) if (a.startedAt < cutoff) this.attempts.delete(state);
  }

  /** Start a sign-in: a fresh crypto-random state, nonce and PKCE verifier,
   *  the latter two kept here, bound to the state. Returns the Keycloak URL to
   *  send the browser to and the state the browser must bring back. */
  async beginLogin(redirectUri: string): Promise<{ url: string; state: string }> {
    this.pruneExpired();
    if (this.attempts.size >= MAX_PENDING_ATTEMPTS) {
      throw new Error(`Too many Keycloak sign-ins in progress (${MAX_PENDING_ATTEMPTS}) — refusing to start another`);
    }
    const client = await this.client();
    const state = generators.state();
    const attempt: LoginAttempt = { codeVerifier: generators.codeVerifier(), nonce: generators.nonce(), startedAt: this.now() };
    this.attempts.set(state, attempt);
    const url = client.authorizationUrl({
      scope: "openid profile email",
      state,
      nonce: attempt.nonce,
      code_challenge: generators.codeChallenge(attempt.codeVerifier),
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
    });
    return { url, state };
  }

  /** Finish the sign-in the browser's own state names. That attempt is
   *  consumed whatever happens — a state is single-use. `null` is a refused
   *  sign-in (unknown, used or expired state; a callback or ID token that
   *  fails validation, including its nonce; a username outside the charset),
   *  each logged with its reason. Anything else — Keycloak unreachable, say —
   *  throws. */
  async completeLogin(params: CallbackParamsType, redirectUri: string, browserState: string): Promise<UserRecord | null> {
    const attempt = browserState ? this.attempts.get(browserState) : undefined;
    if (browserState) this.attempts.delete(browserState);
    if (!attempt) {
      console.warn("[bastion] Keycloak sign-in refused: the browser's state names no sign-in in progress (unknown, already used, or the Bastion restarted)");
      return null;
    }
    if (this.now() - attempt.startedAt > LOGIN_ATTEMPT_TTL_MS) {
      console.warn("[bastion] Keycloak sign-in refused: the attempt is older than five minutes");
      return null;
    }

    const client = await this.client();
    let claims: Record<string, unknown>;
    try {
      const tokenSet = await client.callback(redirectUri, params, {
        state: browserState,
        nonce: attempt.nonce,
        code_verifier: attempt.codeVerifier,
      });
      claims = tokenSet.claims();
    } catch (err) {
      // RPError: the callback or ID token failed OUR checks (state, nonce,
      // signature, issuer, audience, expiry). OPError: Keycloak refused the
      // exchange (a used or forged code, a wrong verifier). Both are a
      // refused sign-in, not a fault.
      if (err instanceof errors.RPError || err instanceof errors.OPError) {
        console.warn(`[bastion] Keycloak sign-in refused: ${err.message}`);
        return null;
      }
      throw err;
    }
    const username = claims[this.cfg.keycloakUsernameClaim];
    if (typeof username !== "string" || !/^[a-z0-9_-]+$/.test(username)) {
      console.warn(`[bastion] Keycloak sign-in refused: claim ${this.cfg.keycloakUsernameClaim} is not a username of [a-z0-9_-]`);
      return null;
    }
    const roles: string[] =
      (claims["realm_access"] as { roles?: string[] } | undefined)?.roles ?? [];
    const user: UserRecord = { username, isAdmin: roles.includes(this.cfg.keycloakAdminRole) };
    this.recordSignIn(user);
    return user;
  }

  // Write operations not supported for Keycloak (IdP manages users)
  async authenticate(_u: string, _p: string): Promise<UserRecord | null> {
    throw new Error("Direct authentication not supported for Keycloak provider — use OIDC flow");
  }
  /** What keycloak-users.json says now; throws, naming it, if it cannot be read. */
  async getUser(username: string): Promise<UserRecord | null> {
    const users = readKeycloakUsers(this.usersFile);
    const u = Object.hasOwn(users, username) ? users[username] : undefined;
    return u ? { username, isAdmin: u.isAdmin } : null;
  }
  async listUsers(): Promise<UserRecord[]> { return []; }
  async createUser(): Promise<void> { throw new Error("User management not supported for Keycloak provider"); }
  async deleteUser(): Promise<void> { throw new Error("User management not supported for Keycloak provider"); }
  async updatePassword(): Promise<void> { throw new Error("Password management not supported for Keycloak provider"); }
  async setAdmin(): Promise<void> { throw new Error("Role management not supported for Keycloak provider"); }
  // In Keycloak mode the IdP owns all users, so there is nothing to bootstrap.
  async needsBootstrap(): Promise<boolean> { return false; }
  async bootstrapAdmin(): Promise<void> { throw new Error("Bootstrap not applicable for Keycloak provider"); }
}
