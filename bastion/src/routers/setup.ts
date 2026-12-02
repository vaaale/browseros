import { Router } from "express";
import express from "express";
import type { Config } from "../config";
import { SetupClosedError } from "../auth/index";
import type { AuthProvider } from "../auth/index";
import { startSession } from "../sessions";
import { recordBootstrapAdmin } from "../audit-log";
import type { SetupToken } from "../setup-token";

const parseBody = [express.json(), express.urlencoded({ extended: false })];

// In-process lock to prevent concurrent bootstrap submissions creating
// duplicate admin accounts.
let bootstrapLock = false;

/** First-run setup. Open only while the user store does not exist
 *  (provider.needsBootstrap) AND only to the holder of the one-time token the
 *  Bastion printed to its log (setup-token.ts). */
export function createSetupRouter(cfg: Config, provider: AuthProvider, setupToken: SetupToken): Router {
  const router = Router();

  // GET /setup/state — returns whether first-run bootstrap is needed.
  // Used by the SPA on startup to decide whether to redirect to /setup.
  router.get("/state", async (_req, res, next) => {
    try {
      const needsBootstrap = await provider.needsBootstrap();
      // Setup can reopen at runtime (users.yml removed by the operator): make
      // sure a token exists, and is printed, whenever it is open.
      if (needsBootstrap) setupToken.issue();
      res.json({ needsBootstrap, authProvider: cfg.authProvider });
    } catch (err) {
      next(err);
    }
  });

  // POST /setup — creates the initial admin account (simple auth only).
  router.post("/", ...parseBody, async (req, res) => {
    if (cfg.authProvider !== "simple") {
      res.status(400).json({ error: "Bootstrap not applicable for Keycloak provider" });
      return;
    }
    const { password, token } = req.body as { password?: string; token?: unknown };
    if (bootstrapLock) {
      res.status(409).json({ error: "Bootstrap already in progress — try again shortly" });
      return;
    }
    bootstrapLock = true;
    try {
      if (!(await provider.needsBootstrap())) {
        res.status(409).json({ error: "Setup is closed — use the login page" });
        return;
      }
      setupToken.issue(); // no-op when it exists; a reopened setup gets one
      if (!setupToken.matches(token)) {
        res.status(403).json({ error: "Setup token missing or wrong — open the setup link printed in the Bastion's log" });
        return;
      }
      if (!password || password.length < 8) {
        res.status(400).json({ error: "Password must be at least 8 characters" });
        return;
      }
      const adminUser = process.env.ADMIN_USER ?? "admin";
      // Creates the users file only if it still does not exist — never
      // overwrites one that appeared since the check above.
      await provider.bootstrapAdmin(adminUser, password);
      setupToken.discard();
      // Audited like a login: this hands out an admin session without a
      // credential check, so it must be visible in the same trail.
      recordBootstrapAdmin(req, adminUser);
      startSession(req, res, adminUser);
      res.json({ ok: true, redirect: "/app/admin" });
    } catch (err) {
      if (err instanceof SetupClosedError) {
        res.status(409).json({ error: "Setup is closed — use the login page" });
        return;
      }
      console.error("[bastion] first-run setup failed:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      bootstrapLock = false;
    }
  });

  return router;
}
