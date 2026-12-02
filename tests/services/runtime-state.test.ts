// A service's runtime.json says "this service is bound to <port> RIGHT NOW" —
// the Supervisor forwards /__supervisor/services/<id>/ws to that port
// (tools/supervisor/lib/control.mjs, resolveServicePort) and
// /api/services/<id>/config hands it to a directly-opened app. So it must exist
// ONLY while the service's worker is bound.
//
// Reproduction (2026-11-05): installing the Terminal item seeded
// system/config/terminal/runtime.json = { port: 3001 } — the item shipped one in
// its config/ defaults, and seedItemConfig copied the whole folder. The service
// was then refused its configured port 3001 (inside BOS's own base+preview
// range), yet every open of the Terminal app was forwarded to 127.0.0.1:3001:
//
//   [supervisor] ws upgrade to 127.0.0.1:3001/__supervisor/services/terminal/ws failed: ECONNREFUSED
//
// Nothing in src/ ever removed the file, either: after a stop, a crash or any
// refused start it kept advertising a port nobody listened on — or one a BOS
// preview had since taken.
//
//   npm run test:unit -- tests/services/runtime-state.test.ts
import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { ServiceManager, serviceManager } from "../../src/core/service/ServiceManager";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import { cancelPendingRestart } from "../../src/core/service/CrashRecovery";
import type { ServiceManifest } from "../../src/core/service/types";
import { installItem } from "../../src/lib/apps/store";
import { useTestDataDir, resetServiceSingletons } from "./_test-env";
import { RESPONSIVE_WORKER, installFixtureService } from "./_worker-fixtures";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

const manifest = (id: string): ServiceManifest => ({ id, name: id, version: "1.0.0", entry: "index.js" });

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Reports `bound` on its FIRST start only (a `.bound-once` marker), and exits
// when the test drops `.crash-now` — so after crash recovery restarts it, the
// new worker is running but bound to nothing: the dead port must not linger.
const BINDS_ONCE_THEN_CRASHES_ON_SIGNAL = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("fs");
const path = require("path");
if (parentPort) {
  const marker = path.join(workerData.configDirPath, ".bound-once");
  const crashNow = path.join(workerData.configDirPath, ".crash-now");
  parentPort.on("message", (msg) => {
    if (!msg) return;
    if (msg.type === "initialize") {
      parentPort.postMessage({ type: "initialized" });
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, "1");
        parentPort.postMessage({ type: "bound", port: 45678, host: "127.0.0.1" });
        const t = setInterval(() => { if (fs.existsSync(crashNow)) { clearInterval(t); process.exit(1); } }, 10);
      }
    }
    if (msg.type === "dispose") parentPort.postMessage({ type: "disposed" });
  });
}
`;

function setup(label: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- useTestDataDir is a test helper, not a React hook
  const { dir, cleanup } = useTestDataDir(label);
  resetServiceSingletons();
  const configDir = join(dir, "system", "config", "svc");
  mkdirSync(configDir, { recursive: true });
  return {
    dir,
    configDir,
    runtimeFile: join(configDir, "runtime.json"),
    registry: serviceRegistry(),
    dispose: async () => {
      cancelPendingRestart("svc");
      resetServiceSingletons();
      await cleanup();
    },
  };
}

test("a start refused for a reserved port leaves no runtime.json — not even one the install seeded", async () => {
  const { dir, configDir, runtimeFile, registry, dispose } = setup("runtime-state-reserved-port");
  try {
    installFixtureService(dir, "svc", { entrySource: RESPONSIVE_WORKER });
    registry.registerInstalled("svc", manifest("svc"), "/items/svc");
    writeFileSync(join(configDir, "svc.json"), JSON.stringify({ port: 3001, host: "127.0.0.1" }));
    writeFileSync(runtimeFile, JSON.stringify({ port: 3001, host: "127.0.0.1" }));

    await new ServiceManager().start("svc");

    expect(registry.getService("svc")?.state).toBe("stopped");
    expect(existsSync(runtimeFile), "a refused service advertises no port").toBe(false);
  } finally {
    await dispose();
  }
});

test("a running service that never binds does not inherit a previous process's runtime.json", async () => {
  const { dir, runtimeFile, registry, dispose } = setup("runtime-state-stale");
  try {
    installFixtureService(dir, "svc", { entrySource: RESPONSIVE_WORKER });
    registry.registerInstalled("svc", manifest("svc"), "/items/svc");
    writeFileSync(runtimeFile, JSON.stringify({ port: 40153, host: "127.0.0.1" }));

    const manager = new ServiceManager();
    await manager.start("svc", { startupTimeout: 10_000 });

    expect(registry.getService("svc")?.state).toBe("running");
    expect(existsSync(runtimeFile)).toBe(false);
    await manager.stop("svc", { shutdownTimeout: 10_000 });
  } finally {
    await dispose();
  }
});

test("bound writes runtime.json and the registry's port; stop removes both", async () => {
  const { dir, runtimeFile, registry, dispose } = setup("runtime-state-stop");
  try {
    installFixtureService(dir, "svc", { entrySource: BINDS_ONCE_THEN_CRASHES_ON_SIGNAL });
    registry.registerInstalled("svc", manifest("svc"), "/items/svc");

    const manager = new ServiceManager();
    await manager.start("svc", { startupTimeout: 10_000 });
    await waitFor(() => existsSync(runtimeFile));
    expect(JSON.parse(readFileSync(runtimeFile, "utf8"))).toEqual({ port: 45678, host: "127.0.0.1" });
    expect(registry.getService("svc")?.boundPort).toBe(45678);

    await manager.stop("svc", { shutdownTimeout: 10_000 });

    expect(existsSync(runtimeFile), "a stopped service advertises no port").toBe(false);
    expect(registry.getService("svc")?.boundPort, "nor does Settings → Services").toBeNull();
  } finally {
    await dispose();
  }
});

test("a crash takes the dead worker's port with it", async () => {
  test.setTimeout(60_000);
  const { dir, configDir, runtimeFile, registry, dispose } = setup("runtime-state-crash");
  // handleCrash restarts through the singleton, so start and stop through it too.
  const manager = serviceManager();
  try {
    installFixtureService(dir, "svc", { entrySource: BINDS_ONCE_THEN_CRASHES_ON_SIGNAL });
    registry.registerInstalled("svc", manifest("svc"), "/items/svc");

    await manager.start("svc", { startupTimeout: 30_000 });
    await waitFor(() => existsSync(runtimeFile));
    const first = registry.getService("svc")?.worker;

    writeFileSync(join(configDir, ".crash-now"), "1");
    await waitFor(() => {
      const s = registry.getService("svc");
      return s?.state === "running" && !!s.worker && s.worker !== first;
    }, 30_000);

    expect(existsSync(runtimeFile), "the restarted worker bound nothing; 45678 died with the old one").toBe(false);
    await manager.stop("svc", { shutdownTimeout: 30_000 });
  } finally {
    await dispose();
  }
});

test("installing an item never seeds a runtime.json it ships — only its config defaults", async () => {
  const { dir, dispose } = setup("runtime-state-install");
  try {
    // 071: an own item is written into one of the user's marketplaces, so there must be one.
    makeMarketplace(dir, "own");
    await installItem({
      name: "Shell",
      id: "shell",
      files: {
        "app/index.html": "<!doctype html>",
        "config/shell.json": JSON.stringify({ port: 0 }),
        "config/runtime.json": JSON.stringify({ port: 3001, host: "127.0.0.1" }),
      },
    });

    const seeded = join(dir, "system", "config", "shell");
    expect(JSON.parse(readFileSync(join(seeded, "shell.json"), "utf8"))).toEqual({ port: 0 });
    expect(existsSync(join(seeded, "runtime.json")), "runtime.json is ServiceManager's, written on bind").toBe(false);
  } finally {
    await dispose();
  }
});
