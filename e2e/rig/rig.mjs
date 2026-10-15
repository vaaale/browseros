import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import { rigPaths, rigEnv, rigOrigins, rigRoot, snapshotDiff, DEFAULT_BASE_PORT, DEFAULT_PUBLIC_PORT } from "./env.mjs";

const exec = promisify(execFile);

// Provision, start, verify, destroy — the instance the e2e suite tests.
//
// It is NEVER the developer's checkout and never a server that happened to be
// listening (see the spec: docs/plans/2026-10-11-e2e-rig.md). The same module
// backs the local script and the Docker service, which differ only in where
// they run it.

const REPO_SOURCE = process.cwd();

function log(msg) {
  process.stdout.write(`[e2e-rig] ${msg}\n`);
}

/** The host facts a run must not change (SC-001). Cheap enough to take twice. */
export async function hostSnapshot() {
  const branches = async (dir) => {
    if (!existsSync(path.join(dir, ".git"))) return [];
    const { stdout } = await exec("git", ["branch", "--format=%(refname:short)"], { cwd: dir }).catch(() => ({ stdout: "" }));
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean).map((b) => `${path.basename(dir)}:${b}`);
  };
  const specStores = await fs.readdir(path.join(REPO_SOURCE, "data", "specs")).catch(() => []);
  const repos = [REPO_SOURCE, path.join(REPO_SOURCE, "data", "user-apps"), ...specStores.map((s) => path.join(REPO_SOURCE, "data", "specs", s))];
  const all = [];
  for (const r of repos) all.push(...(await branches(r)));
  // BRANCHES, not the working tree. Branches are what a Supervisor can destroy
  // (it reclaims every `bos/*` merged into the base branch it adopts) and what
  // it actually did destroy once. The working tree is NOT checked: the rig owns
  // a clone and cannot reach the developer's files, while the developer edits
  // them freely during a run — checking it reports their own typing as damage.
  return { branches: all };
}

/** A clone of the repo for the instance to own, plus its node_modules.
 *
 *  `--shared` so this costs no object copy, and `--reflink=auto` for
 *  node_modules — the same trick worktree.mjs uses to avoid a multi-GB copy.
 *  The clone is disposable: whatever the Supervisor does to its branches,
 *  worktrees or working tree stays inside the rig root. */
async function provisionRepo(paths) {
  if (existsSync(path.join(paths.repo, ".git"))) return;
  log(`cloning ${REPO_SOURCE} -> ${paths.repo}`);
  await exec("git", ["clone", "--shared", "--no-hardlinks", "--quiet", REPO_SOURCE, paths.repo]);
  const srcModules = path.join(REPO_SOURCE, "node_modules");
  if (existsSync(srcModules)) {
    log("copying node_modules (reflink where the filesystem allows)");
    await exec("cp", ["-a", "--reflink=auto", srcModules, path.join(paths.repo, "node_modules")]).catch(async (e) => {
      // A plain copy is slow but correct; a rig that silently has no deps
      // fails later as a baffling "next: not found".
      log(`reflink copy failed (${e.message}) — falling back to a plain copy`);
      await exec("cp", ["-a", srcModules, path.join(paths.repo, "node_modules")]);
    });
  }
}

/** The first-run wizard flag, in the RIG's data dir.
 *
 *  e2e/global-setup.ts wrote this into `process.cwd()/data` — the developer's
 *  — and its own comment admitted it: "until BOS supports a separate data dir
 *  (DataFS), e2e runs against the app's real data dir". Everything else the
 *  suite needs, BOS seeds itself on first run (ensureStores, seed/agents,
 *  seed/skills, seed/method-packs); a test that needs more seeds it through
 *  the API, per AGENTS.md §3. */
async function seedFirstRun(paths) {
  const dir = path.join(paths.data, "config");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "system.json");
  let current = {};
  try {
    current = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err; // a corrupt file is not "no file"
  }
  await fs.writeFile(file, JSON.stringify({ ...current, setupComplete: true }, null, 2), "utf8");
}

async function waitHealthy(url, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await fetch(`${url}/api/health`).then((r) => r.ok).catch(() => false);
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`${what} never became healthy at ${url} within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Compile the routes the suite will click, before it clicks them.
 *
 * In dev mode Next compiles on demand, so the FIRST open of an app window can
 * take longer than an assertion's timeout — and the suite then reports "window
 * never appeared", which reads as a product bug. A real deployment is warm; the
 * rig hands over a warm instance rather than making every test pay for the
 * first compile. (Raising the timeout instead would be the workaround: it hides
 * the cost rather than removing it, and AGENTS.md §3 says so.)
 *
 * The app list comes from the desktop itself — `dock-<id>` — so a new built-in
 * app is warmed without anyone remembering to add it here.
 */
async function warmRoutes(base) {
  // `/` first: on a cold rig this is the 20-second one (measured: "GET / 200 in
  // 20.1s"), and it is the compile every test would otherwise queue behind.
  //
  // Then the routes the desktop calls while booting — taken from watching a
  // real boot, not guessed. NOT `/apps/<id>/`: that route serves INSTALLED
  // items through `data/system/<id>`, so asking it for a built-in app is a 404
  // (the first version of this warmed ten of them, all 404, warming nothing).
  const boot = [
    "/api/system/session",
    "/api/system/setup",
    "/api/events/count",
    "/api/events/stream?since=0",
    "/api/assistant/runs?all=1",
    "/api/logs?level=error&limit=50",
    "/api/voice",
    "/api/gitops/sessions",
  ];
  const t0 = Date.now();
  await fetch(base).catch(() => undefined);
  await Promise.all(boot.map((r) => fetch(`${base}${r}`).catch(() => undefined)));
  log(`warmed the page and ${boot.length} boot routes in ${Date.now() - t0}ms`);
}

export async function startRig(opts = {}) {
  const root = opts.root ?? rigRoot(process.env);
  const basePort = Number(opts.basePort ?? process.env.BOS_E2E_BASE_PORT ?? DEFAULT_BASE_PORT);
  const publicPort = Number(opts.publicPort ?? process.env.BOS_E2E_PUBLIC_PORT ?? DEFAULT_PUBLIC_PORT);
  const paths = rigPaths(root);
  const origins = rigOrigins({ basePort, publicPort });

  // An already-running rig is reused, not duplicated. Starting a second
  // Supervisor on the same port leaves a process that dies with
  // "EADDRINUSE: address already in use :::8190" — a half-started instance
  // nobody asked for and nothing tears down.
  const healthy = await fetch(`${origins.supervisor}/api/health`).then((r) => r.ok).catch(() => false);
  if (healthy) {
    const owned = existsSync(path.join(paths.root, "rig.json"));
    if (!owned) {
      throw new Error(
        `something is already listening on ${origins.supervisor} and it is not this rig (no ${paths.root}/rig.json). ` +
          `Stop it, or point the rig elsewhere with BOS_E2E_PUBLIC_PORT.`,
      );
    }
    log(`reusing the rig already running at ${origins.base}`);
    return { root, origins, pid: JSON.parse(await fs.readFile(path.join(paths.root, "rig.json"), "utf8")).pid };
  }

  const snapshot = await hostSnapshot();
  await fs.mkdir(paths.root, { recursive: true });
  await fs.writeFile(path.join(paths.root, "host-snapshot.json"), JSON.stringify(snapshot, null, 2));

  await provisionRepo(paths);
  for (const d of [paths.data, paths.worktrees, paths.clones]) await fs.mkdir(d, { recursive: true });
  await seedFirstRun(paths);

  const env = { ...process.env, ...rigEnv({ root, basePort, publicPort, prod: !!opts.prod }) };
  log(`starting the Supervisor (base :${basePort}, supervisor :${publicPort}, root ${root})`);
  const out = await fs.open(path.join(paths.root, "supervisor.log"), "a");
  const proc = spawn("node", ["tools/supervisor/supervisor.mjs"], {
    cwd: paths.repo,
    env,
    detached: true,
    stdio: ["ignore", out.fd, out.fd],
  });
  proc.unref();
  await fs.writeFile(
    path.join(paths.root, "rig.json"),
    JSON.stringify({ pid: proc.pid, root, basePort, publicPort, origins }, null, 2),
  );

  await waitHealthy(origins.supervisor, 180_000, "the Supervisor");
  await waitHealthy(origins.base, 180_000, "base");
  await warmRoutes(origins.base);
  log(`ready — base ${origins.base}, supervisor ${origins.supervisor}`);
  return { root, origins, pid: proc.pid };
}

/** Stop everything the rig started, remove its root, and PROVE the host is
 *  unchanged. A teardown that is not verified is a teardown that silently
 *  leaves branches behind — which is exactly what happened by hand. */
export async function stopRig(opts = {}) {
  const root = opts.root ?? rigRoot(process.env);
  const paths = rigPaths(root);
  let rig = null;
  try {
    rig = JSON.parse(await fs.readFile(path.join(paths.root, "rig.json"), "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (rig?.pid) {
    log(`stopping the Supervisor (pid ${rig.pid}) and the base server it owns`);
    try {
      process.kill(-rig.pid, "SIGTERM");
    } catch {
      try {
        process.kill(rig.pid, "SIGTERM");
      } catch (err) {
        if (err?.code !== "ESRCH") throw err; // already gone is fine; anything else is not
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  // Anything still bound to the rig's ports is the rig's to kill: it was
  // started from the rig's own repo path, so the match cannot catch a
  // developer's server.
  await exec("pkill", ["-f", `${paths.repo}.*supervisor.mjs`]).catch(() => undefined);
  await exec("pkill", ["-f", `next dev -p ${rig?.basePort ?? DEFAULT_BASE_PORT}`]).catch(() => undefined);

  let before = null;
  try {
    before = JSON.parse(await fs.readFile(path.join(paths.root, "host-snapshot.json"), "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  await fs.rm(paths.root, { recursive: true, force: true });
  log(`removed ${paths.root}`);

  if (!before) {
    log("no pre-run snapshot was recorded — cannot verify the host is unchanged");
    return { verified: false };
  }
  const diff = snapshotDiff(before, await hostSnapshot());
  if (diff) {
    log(`THE RUN CHANGED THE HOST:\n${diff}`);
    return { verified: true, clean: false, diff };
  }
  log("host verified unchanged — nothing left behind");
  return { verified: true, clean: true };
}
