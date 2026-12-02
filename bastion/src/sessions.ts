import fs from "fs";
import path from "path";
import { createHash, randomBytes } from "crypto";
import jwt from "jsonwebtoken";
import { createHmac } from "node:crypto";
import type { IncomingMessage } from "http";
import type { TLSSocket } from "tls";
import type { Request, Response } from "express";
import type { Config } from "./config";
import type { UserDirectory } from "./auth/index";
import { writeFileAtomicSync } from "./atomic-write";

// ── A session is identity, never authority ──────────────────────────────────
//
// The cookie used to be a JWT carrying `{ username, isAdmin }`, trusted as-is:
// a demoted admin kept the admin portal, a deleted user kept their BOS, a
// changed password ended nothing, logout only asked the browser to forget a
// cookie that stayed valid — and the rolling refresh re-signed the same claims
// for as long as the user stayed active.
//
// Now:
//  - The cookie is a signed `{ username, sid }`. `sid` names a session held
//    HERE, in `<dataDir>/sessions.json` (by its hash), so it survives a
//    restart and ending it is real: logout, logout-everywhere, a password
//    change and a deleted user all remove it.
//  - Every request re-reads the user from the one user store (the provider):
//    a user who no longer exists has no session, and `isAdmin` is whatever
//    the store says NOW — a demotion or promotion takes effect on the next
//    request, without signing anyone out.

export interface Session {
  username: string;
  /** From the user store at the time of this request — never from the token. */
  isAdmin: boolean;
  sid: string;
  /** When the presented token was issued (seconds since the epoch). */
  issuedAt: number;
}

interface TokenClaims {
  username: string;
  sid: string;
  iat: number;
  exp: number;
}

interface StoredSession {
  username: string;
  /** ms since the epoch; the idle window, extended by the rolling refresh. */
  expiresAt: number;
}

interface SessionsFile {
  version: 1;
  /** Keyed by sha256(sid): the file alone never yields a usable session. */
  sessions: Record<string, StoredSession>;
}

const COOKIE_NAME = "bos_session";
// Rolling (sliding) session: the TTL is a MAX-IDLE window, not a hard cap from
// login. As long as the user is active, the cookie is periodically re-issued,
// so an active session never expires mid-work.
const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours of inactivity
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
// Re-issue once the token passes this fraction of its lifetime, bounding how
// often we re-sign (at most ~once per TTL/2 per active user) while keeping a
// wide safety margin before expiry.
const SESSION_REFRESH_AFTER = 0.5;

const hashSid = (sid: string): string => createHash("sha256").update(sid, "utf8").digest("hex");

/** The server-side half of every session. Synchronous from read to write, so
 *  no two changes interleave. */
class SessionStore {
  private sessions: Record<string, StoredSession>;

  constructor(private readonly file: string, private readonly now: () => number) {
    this.sessions = SessionStore.read(file);
  }

  /** ENOENT is "no sessions yet"; anything else is an error naming the file —
   *  never "nobody is signed in", which would silently drop every session. */
  private static read(file: string): Record<string, StoredSession> {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(`Cannot read the session store ${file}: ${(err as Error).message}`, { cause: err });
    }
    let parsed: SessionsFile;
    try {
      parsed = JSON.parse(raw) as SessionsFile;
    } catch (err) {
      throw new Error(`The session store ${file} is not valid JSON: ${(err as Error).message}`, { cause: err });
    }
    if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== "object") {
      throw new Error(`The session store ${file} is not a version-1 session store`);
    }
    return parsed.sessions;
  }

  /** Write the store, dropping what has expired. Throws on failure. */
  private persist(): void {
    const now = this.now();
    for (const [k, s] of Object.entries(this.sessions)) if (s.expiresAt <= now) delete this.sessions[k];
    const data: SessionsFile = { version: 1, sessions: this.sessions };
    writeFileAtomicSync(this.file, JSON.stringify(data));
  }

  create(username: string): string {
    const sid = randomBytes(32).toString("base64url");
    this.sessions[hashSid(sid)] = { username, expiresAt: this.now() + SESSION_TTL_MS };
    this.persist();
    return sid;
  }

  /** The live session `sid` names for `username`, if any. */
  get(sid: string, username: string): StoredSession | undefined {
    const s = this.sessions[hashSid(sid)];
    if (!s || s.username !== username || s.expiresAt <= this.now()) return undefined;
    return s;
  }

  extend(sid: string): void {
    const s = this.sessions[hashSid(sid)];
    if (!s) return;
    s.expiresAt = this.now() + SESSION_TTL_MS;
    this.persist();
  }

  delete(sid: string): void {
    delete this.sessions[hashSid(sid)];
    this.persist();
  }

  deleteUser(username: string): void {
    for (const [k, s] of Object.entries(this.sessions)) if (s.username === username) delete this.sessions[k];
    this.persist();
  }
}

interface SessionsState {
  cfg: Config;
  users: UserDirectory;
  store: SessionStore;
  now: () => number;
}

let state: SessionsState | null = null;

/** Bind sessions to the deployment's config and its one user store, loading
 *  the server-side half from `<dataDir>/sessions.json`. Called once at start
 *  (by createBastionApp); throws if that file exists but cannot be read. */
export function initSessions(cfg: Config, users: UserDirectory, opts: { now?: () => number } = {}): void {
  const now = opts.now ?? Date.now;
  state = { cfg, users, now, store: new SessionStore(path.join(cfg.dataDir, "sessions.json"), now) };
}

function requireState(): SessionsState {
  if (!state) throw new Error("[bastion] sessions used before initSessions()");
  return state;
}

// ── Cookies ─────────────────────────────────────────────────────────────────

/** Whether the browser reached the Bastion over https. Either the Bastion's
 *  public URL says so, or the request does: TLS on this socket, or — behind
 *  Traefik/Dokploy, where TLS ends at the proxy — `X-Forwarded-Proto: https`.
 *  The header is trusted in one direction only: it can add `Secure`, never
 *  remove it (a spoofed header on plain http only makes the sender's own
 *  cookie unusable), so plain-http local dev keeps working. */
export function isHttps(req: Pick<IncomingMessage, "headers" | "socket">, cfg: Pick<Config, "publicUrl">): boolean {
  if (/^https:/i.test(cfg.publicUrl)) return true;
  if ((req.socket as TLSSocket | undefined)?.encrypted) return true;
  const proto = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}

/** The attributes every Bastion cookie carries. */
export function cookieOptions(
  req: Pick<IncomingMessage, "headers" | "socket">,
  cfg: Pick<Config, "publicUrl">,
): { httpOnly: true; sameSite: "lax"; secure: boolean; path: "/" } {
  return { httpOnly: true, sameSite: "lax", secure: isHttps(req, cfg), path: "/" };
}

function signToken(username: string, sid: string): string {
  const { cfg, now } = requireState();
  return jwt.sign({ username, sid, iat: Math.floor(now() / 1000) }, cfg.jwtSecret, { expiresIn: SESSION_TTL_SECONDS });
}

/** A raw Set-Cookie value — for the proxy path, where Express's res.cookie()
 *  would be dropped by the proxied response and the value is injected into
 *  the upstream response's Set-Cookie headers instead. Attributes match
 *  startSession(). */
function setCookieHeader(req: Pick<IncomingMessage, "headers" | "socket">, token: string): string {
  const secure = isHttps(req, requireState().cfg) ? "; Secure" : "";
  return `${COOKIE_NAME}=${token}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

// ── Sessions ────────────────────────────────────────────────────────────────

/** Sign `username` in: a new server-side session and its cookie. */
export function startSession(req: Request, res: Response, username: string): void {
  const { store, cfg } = requireState();
  const sid = store.create(username);
  res.cookie(COOKIE_NAME, signToken(username, sid), { ...cookieOptions(req, cfg), maxAge: SESSION_TTL_MS });
}

/** Verify a raw session token (a cookie's value) against the server-side
 *  session and the user store. The transport-independent core of
 *  authenticate(), split out because the WebSocket upgrade path has no
 *  cookie-parser (or Express `Request`) in front of it at all — `server.on(
 *  "upgrade")` fires outside the middleware chain — and must still reach the
 *  exact same verdict from a raw `Cookie` header. */
export async function authenticateToken(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const { cfg, now } = requireState();
  let claims: TokenClaims;
  try {
    claims = jwt.verify(token, cfg.jwtSecret, { algorithms: ["HS256"], clockTimestamp: Math.floor(now() / 1000) }) as TokenClaims;
  } catch (err) {
    // A forged, expired or garbled cookie is a request without a session.
    if (err instanceof jwt.JsonWebTokenError) return null; // TokenExpiredError and NotBeforeError extend it
    throw err;
  }
  // A token from before server-side sessions carries no sid: it is refused,
  // so every such session ends once (the user signs in again).
  if (typeof claims.sid !== "string" || typeof claims.username !== "string") return null;
  const user = await activeSessionUser(claims.sid, claims.username);
  return user ? { username: user.username, isAdmin: user.isAdmin, sid: claims.sid, issuedAt: claims.iat } : null;
}

async function activeSessionUser(sid: string, username: string) {
  const { store, users } = requireState();
  if (!store.get(sid, username)) return null;
  const user = await users.getUser(username);
  if (!user) {
    // Removed from the user store (by hand, say): end the session now, so the
    // name's next owner never inherits it.
    store.delete(sid);
    return null;
  }
  return user;
}

const PROXY_TICKET_AUDIENCE = "bos-browser-proxy";
const PROXY_TICKET_SECONDS = 300;

function proxyTicketKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(PROXY_TICKET_AUDIENCE).digest();
}

export function mintProxyTicket(session: Session): string {
  const { cfg, now } = requireState();
  return jwt.sign(
    { username: session.username, sid: session.sid, iat: Math.floor(now() / 1000) },
    proxyTicketKey(cfg.jwtSecret),
    { algorithm: "HS256", audience: PROXY_TICKET_AUDIENCE, expiresIn: PROXY_TICKET_SECONDS },
  );
}

export async function authenticateProxyTicket(ticket: string): Promise<string | null> {
  const { cfg, now } = requireState();
  let claims: string | jwt.JwtPayload;
  try {
    claims = jwt.verify(ticket, proxyTicketKey(cfg.jwtSecret), {
      algorithms: ["HS256"],
      audience: PROXY_TICKET_AUDIENCE,
      clockTimestamp: Math.floor(now() / 1000),
    });
  } catch (err) {
    if (err instanceof jwt.JsonWebTokenError) return null;
    throw err;
  }
  if (typeof claims === "string" || typeof claims.sid !== "string" || typeof claims.username !== "string") return null;
  return (await activeSessionUser(claims.sid, claims.username))?.username ?? null;
}

/** The request's session, or null. */
export async function authenticate(req: Request): Promise<Session | null> {
  return authenticateToken((req.cookies as Record<string, string | undefined>)[COOKIE_NAME]);
}

/** Rolling session: once the presented token is past half its life, extend the
 *  server-side session and return the re-issued cookie (a raw Set-Cookie
 *  value); otherwise undefined. A failure to record the extension is
 *  CONTAINED, deliberately: the session stays valid until its current expiry,
 *  so the request goes on without a refreshed cookie, and the error is
 *  reported with its cause. */
export function refreshedSessionCookie(req: Pick<IncomingMessage, "headers" | "socket">, session: Session): string | undefined {
  const { store, now } = requireState();
  if (Math.floor(now() / 1000) - session.issuedAt < SESSION_TTL_SECONDS * SESSION_REFRESH_AFTER) return undefined;
  try {
    store.extend(session.sid);
  } catch (err) {
    console.error(`[bastion] could not extend ${session.username}'s session — it ends at its current expiry:`, err);
    return undefined;
  }
  return setCookieHeader(req, signToken(session.username, session.sid));
}

/** Sign out: end this request's session on the server and clear its cookie. */
export function endSession(req: Request, res: Response, session: Session): void {
  const { store, cfg } = requireState();
  store.delete(session.sid);
  clearSessionCookie(req, res, cfg);
}

/** End every session `username` has — logout everywhere, a password change, a
 *  deleted user. Throws if the store cannot be written. */
export function endAllSessions(username: string): void {
  requireState().store.deleteUser(username);
}

export function clearSessionCookie(req: Pick<IncomingMessage, "headers" | "socket">, res: Response, cfg: Pick<Config, "publicUrl">): void {
  res.clearCookie(COOKIE_NAME, cookieOptions(req, cfg));
}

/** Pull the session token out of a raw `Cookie` request header. Only the one
 *  cookie we care about is extracted — this is deliberately not a general
 *  cookie parser, and never a substitute for cookie-parser on the HTTP path. */
export function sessionTokenFromCookieHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const sep = part.indexOf("=");
    if (sep === -1) continue;
    if (part.slice(0, sep).trim() !== COOKIE_NAME) continue;
    return decodeURIComponent(part.slice(sep + 1).trim());
  }
  return undefined;
}
