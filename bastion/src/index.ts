import http from "http";
import { loadConfig } from "./config";
import { loadProvider } from "./auth/index";
import { createBastionApp } from "./app";
import { initLifecycle, reconcileOnStartup, getAllInstances, stopInstance } from "./lifecycle";
import { initLogStore } from "./log-store";
import { initAuditLog } from "./audit-log";
import { resolveVolumeBaseHost } from "./docker";
import { ensureSourceRepoHasHistory } from "./provision";

async function main(): Promise<void> {
  const cfg = loadConfig();

  // Self-discover the HOST-absolute path for our own /user-data mount (024
  // FR-020) instead of trusting an operator-supplied, invocation-dependent
  // env var. Falls back to the cwd-relative placeholder set by loadConfig()
  // when not running in a container at all (e.g. local dev).
  await resolveVolumeBaseHost(cfg);

  const provider = await loadProvider(cfg);

  // Give the deployment's source checkout real history BEFORE serving. Dokploy
  // clones it shallow and re-clones it on every redeploy, which breaks the
  // per-user clones that fetch from it. Awaited so a user cannot trigger a
  // source update that races the repair; it costs seconds and never throws.
  await ensureSourceRepoHasHistory(cfg);

  initLifecycle(cfg, provider);
  initLogStore(cfg.dataDir);
  // Login audit trail — a no-op unless AUTH_PROVIDER=simple (see audit-log.ts).
  initAuditLog(cfg);

  const { app, proxy: bosProxy } = await createBastionApp(cfg, provider, { instances: { stop: stopInstance } });

  const server = http.createServer(app);

  // WebSocket upgrades bypass Express entirely (`server.on("upgrade")` is a
  // server-level event, not a middleware), so they must be wired explicitly
  // to the proxy — which authenticates them and routes each to exactly one
  // user's container. Without this call no upgrade is served at all; the
  // per-user proxies deliberately set `ws: false` so nothing can self-wire an
  // unauthenticated, fan-out listener behind our back (see proxy.ts).
  bosProxy.upgrade(server);

  server.listen(cfg.port, () => {
    console.log(`[bastion] Listening on :${cfg.port}  auth=${cfg.authProvider}`);
  });

  // Reconcile running containers with our state map
  reconcileOnStartup(cfg).catch((err: Error) =>
    console.error("[bastion] Reconciliation failed:", err),
  );

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[bastion] ${signal} received — stopping all user containers…`);
    server.close();
    const running = getAllInstances().filter((s) => s.status === "running" || s.status === "unhealthy");
    const results = await Promise.allSettled(running.map((s) => {
      console.log(`[bastion] stopping container for ${s.username}`);
      return stopInstance(s.username, `bastion shutdown (${signal})`);
    }));
    // Exiting anyway is deliberate — the Bastion is going down — but a
    // container left running is said, with its cause, never "all stopped".
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        failed++;
        console.error(`[bastion] could not stop ${running[i].username}'s container:`, r.reason);
      }
    });
    console.log(failed ? `[bastion] ${failed} container(s) could not be stopped (above), exiting.` : "[bastion] all containers stopped, exiting.");
    process.exit(0);
  }

  process.on("SIGINT",  () => { void shutdown("SIGINT");  });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
}

main().catch((err: Error) => {
  console.error("[bastion] Fatal startup error:", err);
  process.exit(1);
});
