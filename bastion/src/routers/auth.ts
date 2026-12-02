import { Router } from "express";
import express from "express";
import type { Config } from "../config";
import type { AuthProvider, UserRecord } from "../auth/index";
import { authenticate, startSession, endSession, endAllSessions, clearSessionCookie, cookieOptions } from "../sessions";
import { KeycloakProvider, LOGIN_ATTEMPT_TTL_MS } from "../auth/keycloak";
import { recordLoginAttempt } from "../audit-log";
import type { LoginFailureReason } from "../audit-log";

const parseBody = [express.json(), express.urlencoded({ extended: false })];
const OIDC_STATE_COOKIE = "oidc_state";

export function createAuthRouter(cfg: Config, provider: AuthProvider): Router {
  const router = Router();
  // NOTE: NO router-level body parsers here. This router is mounted at "/" which
  // matches every path. A router.use(express.json()) would consume the body of
  // every request — including PATCH /api/* proxied to BOS — before the proxy
  // catch-all sees it. Body parsers are applied per-route only (POST /login).

  // ── Login page redirect ────────────────────────────────────────────────────
  // Authenticated users hitting /login go to / (proxy handles BOS or status).
  // Unauthenticated users get the SPA login page.
  router.get("/login", async (req, res, next) => {
    try {
      if (await authenticate(req)) { res.redirect("/"); return; }
      // First-run: while the user store does not exist, show the bootstrap setup page
      // instead of the normal login. This check is server-side so it works even
      // before the SPA's BootstrapGuard has a chance to run.
      if (await provider.needsBootstrap()) {
        res.redirect("/app/setup");
        return;
      }
      res.redirect("/app/login");
    } catch (err) {
      next(err);
    }
  });
  // NOTE: no GET / handler here — the proxy catch-all owns the root path.

  // ── Simple login ───────────────────────────────────────────────────────────
  // Every outcome here is written to the audit log (audit-log.ts). The log
  // distinguishes unknown_user from bad_password — which the HTTP RESPONSE
  // deliberately does not, to avoid user enumeration — because that
  // distinction is exactly what makes a credential-stuffing sweep legible
  // after the fact. It never records the submitted password.
  router.post("/login", ...parseBody, async (req, res) => {
    const { username, password } = req.body as { username?: string; password?: string };
    if (!username || !password) {
      recordLoginAttempt(req, { username, outcome: "failure", reason: "missing_credentials" });
      res.status(400).json({ error: "username and password required" });
      return;
    }
    let record: UserRecord | null = null;
    let reason: LoginFailureReason | null = null;
    try {
      record = await provider.authenticate(username, password);
      if (!record) reason = (await provider.getUser(username)) ? "bad_password" : "unknown_user";
    } catch (err) {
      // Answered like any failed login (no detail leaks to the client), but
      // a fault, not a wrong password: audited as such and logged with its cause.
      console.error("[bastion] login: the auth provider failed:", err);
      record = null;
      reason = "provider_error";
    }
    if (!record) {
      recordLoginAttempt(req, { username, outcome: "failure", reason: reason ?? "provider_error" });
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }
    recordLoginAttempt(req, { username: record.username, outcome: "success", isAdmin: record.isAdmin });
    try {
      startSession(req, res, record.username);
    } catch (err) {
      console.error(`[bastion] login: could not start a session for ${record.username}:`, err);
      res.status(500).json({ error: "Could not start a session" });
      return;
    }
    res.json({ ok: true, username: record.username, isAdmin: record.isAdmin });
  });

  // ── Keycloak OIDC ──────────────────────────────────────────────────────────
  router.get("/auth/keycloak", async (req, res, next) => {
    if (!(provider instanceof KeycloakProvider)) {
      res.status(501).json({ error: "Keycloak not configured" });
      return;
    }
    try {
      const { url, state } = await provider.beginLogin(`${cfg.publicUrl}/auth/callback`);
      // Binds this browser to the attempt (CSRF): the callback is completed
      // only for the state this cookie names. The attempt's PKCE verifier and
      // nonce stay inside the Bastion (auth/keycloak.ts).
      res.cookie(OIDC_STATE_COOKIE, state, { ...cookieOptions(req, cfg), maxAge: LOGIN_ATTEMPT_TTL_MS });
      res.redirect(url);
    } catch (err) {
      next(err);
    }
  });

  router.get("/auth/callback", async (req, res) => {
    if (!(provider instanceof KeycloakProvider)) {
      res.status(501).json({ error: "Keycloak not configured" });
      return;
    }
    const browserState = (req.cookies as Record<string, string | undefined>)[OIDC_STATE_COOKIE] ?? "";
    res.clearCookie(OIDC_STATE_COOKIE, cookieOptions(req, cfg));
    const params = req.query as Record<string, string>;
    const redirectUri = `${cfg.publicUrl}/auth/callback`;
    let record: UserRecord | null;
    try {
      record = await provider.completeLogin(params, redirectUri, browserState);
    } catch (err) {
      console.error("[bastion] Keycloak sign-in failed:", err);
      record = null;
    }
    if (!record) {
      res.redirect("/app/login?error=auth_failed");
      return;
    }
    try {
      startSession(req, res, record.username);
    } catch (err) {
      console.error(`[bastion] Keycloak sign-in: could not start a session for ${record.username}:`, err);
      res.redirect("/app/login?error=auth_failed");
      return;
    }
    res.redirect("/");
  });

  // ── Logout ─────────────────────────────────────────────────────────────────
  // Ends the session on the server, not only in the browser: the cookie value
  // is dead even if replayed. `{ everywhere: true }` ends every session the
  // user has, on every device.
  router.post("/logout", ...parseBody, async (req, res, next) => {
    try {
      const session = await authenticate(req);
      if (!session) { clearSessionCookie(req, res, cfg); res.json({ ok: true }); return; }
      const { everywhere } = (req.body ?? {}) as { everywhere?: boolean };
      if (everywhere === true) {
        endAllSessions(session.username);
        clearSessionCookie(req, res, cfg);
      } else {
        endSession(req, res, session);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
