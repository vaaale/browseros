import express from "express";
import type { Express } from "express";
import cookieParser from "cookie-parser";
import path from "path";
import fs from "fs";
import type { Config } from "./config";
import type { AuthProvider } from "./auth/index";
import { createAuthRouter } from "./routers/auth";
import { createAdminRouter } from "./routers/admin";
import { createAccountRouter } from "./routers/account";
import { createSetupRouter } from "./routers/setup";
import { createBosProxy } from "./proxy";
import { SetupToken } from "./setup-token";
import { initSessions } from "./sessions";
import { createUserAdmin } from "./user-admin";
import type { InstanceControl } from "./user-admin";
import type { BosProxy } from "./proxy";

export interface BastionApp {
  app: Express;
  /** The catch-all proxy — its `upgrade(server)` must be wired to the HTTP
   *  server the app is served on (see proxy.ts). */
  proxy: BosProxy;
}

/** The Bastion's HTTP surface, in its one mount order. Split out of index.ts
 *  so the tests drive the same wiring production serves — the order is
 *  load-bearing (setup before auth, the proxy catch-all last, no global body
 *  parser) and a test that re-assembled it could not catch a change to it. */
export async function createBastionApp(
  cfg: Config,
  provider: AuthProvider,
  opts: { instances: InstanceControl; now?: () => number },
): Promise<BastionApp> {
  // Sessions answer to the same user store as everything else (sessions.ts).
  initSessions(cfg, provider, { now: opts.now });
  const userAdmin = createUserAdmin(provider, opts.instances);

  const app = express();

  // cookieParser must be global — the proxy middleware reads the session cookie.
  app.use(cookieParser());
  // No global body parsers. app.use("/", ...) matches EVERY path, so putting
  // body parsers there would consume the request body stream before the proxy
  // could forward it. Body parsers are applied inside each router instead.

  // Serve the Vite-built admin/login/account SPA under /app/*
  const uiDist = path.join(__dirname, "..", "ui", "dist");
  app.use("/app", express.static(uiDist));
  app.get("/app/*", (_req, res) => {
    res.sendFile(path.join(uiDist, "index.html"));
  });

  // Avatar serving — no auth required; validates username charset to prevent
  // path traversal before constructing the file path.
  const DEFAULT_AVATAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#374151"/><circle cx="20" cy="16" r="7" fill="#6b7280"/><ellipse cx="20" cy="34" rx="12" ry="8" fill="#6b7280"/></svg>`;
  app.get("/avatar/:username", (req, res) => {
    const { username } = req.params;
    if (!/^[a-z0-9_-]+$/.test(username)) { res.status(400).send("Invalid username"); return; }
    const avatarDir = path.join(cfg.dataDir, "avatars");
    for (const ext of ["png", "jpg", "gif", "webp"]) {
      const f = path.join(avatarDir, `${username}.${ext}`);
      if (fs.existsSync(f)) { res.sendFile(f); return; }
    }
    // Serve bundled SVG default avatar.
    res.setHeader("Content-Type", "image/svg+xml");
    res.send(DEFAULT_AVATAR_SVG);
  });

  // Setup router — no auth required; must be mounted before the auth router.
  // A fresh deployment prints its one-time setup link here, at start.
  const setupToken = new SetupToken(cfg.publicUrl);
  if (await provider.needsBootstrap()) setupToken.issue();
  app.use("/setup", createSetupRouter(cfg, provider, setupToken));

  app.use("/", createAuthRouter(cfg, provider));
  app.use("/admin", createAdminRouter(cfg, provider, userAdmin));
  app.use("/account", createAccountRouter(cfg, userAdmin));

  // BOS proxy — catch-all, must be last, no body parsers applied above this.
  const proxy = createBosProxy(cfg);
  app.use(proxy);

  return { app, proxy };
}
