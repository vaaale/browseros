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
    // A repo whose branches cannot be read is not "a repo with no branches":
    // that answer would let the teardown report an unchanged host it never read.
    const { stdout } = await exec("git", ["branch", "--format=%(refname:short)"], { cwd: dir });
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean).map((b) => `${path.basename(dir)}:${b}`);
  };
  const specStores = await fs.readdir(path.join(REPO_SOURCE, "data", "specs")).catch((err) => {
    if (err?.code === "ENOENT") return [];
    throw err;
  });
  // Every marketplace of the user's (071), whatever it is called.
  const marketplaces = await fs.readdir(path.join(REPO_SOURCE, "data", "user-marketplaces")).catch((err) => {
    if (err?.code === "ENOENT") return [];
    throw err;
  });
  const repos = [
    REPO_SOURCE,
    ...marketplaces.map((m) => path.join(REPO_SOURCE, "data", "user-marketplaces", m)),
    ...specStores.map((s) => path.join(REPO_SOURCE, "data", "specs", s)),
  ];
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
  if (existsSync(srcModules)) await copyNodeModules(srcModules, path.join(paths.repo, "node_modules"));
}

/** The checkout's node_modules, copied into the clone — what it IS: a git
 *  worktree often links its node_modules to the main checkout's, and a copied
 *  LINK points out of the clone, where Turbopack will not compile ("Could not
 *  find the Next.js package") and the rig never becomes healthy. The links
 *  inside it (.bin) stay links. */
export async function copyNodeModules(srcModules, destModules) {
  const real = await fs.realpath(srcModules);
  log(`copying node_modules${real === srcModules ? "" : ` (${real})`} (reflink where the filesystem allows)`);
  await exec("cp", ["-a", "--reflink=auto", real, destModules]).catch(async (e) => {
    // A plain copy is slow but correct; a rig that silently has no deps
    // fails later as a baffling "next: not found".
    log(`reflink copy failed (${e.message}) — falling back to a plain copy`);
    await exec("cp", ["-a", real, destModules]);
  });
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

/** Why `url` is not healthy, or null when it is. A connection that fails at
 *  the network level — nothing listening yet, or a reset while it starts — is
 *  an answer ("not up"), named by its cause; any other failure is thrown. */
async function unhealthyBecause(url) {
  try {
    const res = await fetch(`${url}/api/health`);
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    // undici rejects a network failure as TypeError("fetch failed", { cause }).
    if (!err?.cause) throw err;
    return `${err.message}: ${err.cause.code ?? err.cause.message}`;
  }
}

async function waitHealthy(url, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const why = await unhealthyBecause(url);
    if (why === null) return;
    if (Date.now() > deadline) throw new Error(`${what} never became healthy at ${url} within ${timeoutMs}ms (last: ${why})`);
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
export async function warmRoutes(base) {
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
  // A route is warm once it has ANSWERED: its status and headers mean Next
  // compiled it and ran its handler. The body is then closed, never read —
  // `/api/events/stream` never ends, and its open socket kept the process
  // alive, so `e2e:rig start` printed "ready" and never exited (T105).
  //
  // A route that fails to warm leaves the suite to pay for its compile — the
  // run goes on, and the log says which one and why.
  const warm = async (route) => {
    let res;
    try {
      res = await fetch(`${base}${route}`);
    } catch (err) {
      log(`warming ${route || "/"} failed: ${err.cause?.code ?? err.message}`);
      return;
    }
    // An error page is compiled too, but not the route the desktop calls: a
    // 404 here warms nothing (the first version of this list was ten of them).
    if (!res.ok) log(`warming ${route || "/"} answered HTTP ${res.status}`);
    await res.body?.cancel();
  };
  await warm("");
  await Promise.all(boot.map(warm));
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
  const healthy = (await unhealthyBecause(origins.supervisor)) === null;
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

  // BOS_RIG_SPAWN_METER=<file> meters every spawn of every process the
  // Supervisor starts (spec 058 §3.9); `npm run e2e:rig spawn-report <file>`.
  const spawnMeter = process.env.BOS_RIG_SPAWN_METER ? path.resolve(process.env.BOS_RIG_SPAWN_METER) : "";
  const env = { ...process.env, ...rigEnv({ root, basePort, publicPort, prod: !!opts.prod, spawnMeter, nodeOptions: process.env.NODE_OPTIONS ?? "" }) };
  log(`starting the Supervisor (base :${basePort}, supervisor :${publicPort}, root ${root})`);
  const out = await fs.open(path.join(paths.root, "supervisor.log"), "a");
  const proc = spawn("node", ["tools/supervisor/supervisor.mjs"], {
    cwd: paths.repo,
    env,
    detached: true,
    stdio: ["ignore", out.fd, out.fd],
  });
  proc.unref();
  // The child has its own copy of the descriptor now. Left open, ours was
  // closed by the garbage collector (DEP0137 — an error in a future Node).
  await out.close();
  await fs.writeFile(
    path.join(paths.root, "rig.json"),
    JSON.stringify({ pid: proc.pid, root, basePort, publicPort, origins }, null, 2),
  );

  try {
    await waitHealthy(origins.supervisor, 180_000, "the Supervisor");
    await waitHealthy(origins.base, 180_000, "base");
    await warmRoutes(origins.base);
  } catch (err) {
    // A start that failed half-way must not leave its Supervisor, its dev
    // server and its root behind: Playwright runs no global teardown after a
    // failed global setup, and the next run then collides with them on the
    // base port. The Supervisor's log goes with the root, so its tail is
    // printed first — it is the only record of why.
    log(`start failed: ${err.message}\n--- the Supervisor's log, last lines ---\n${await logTail(path.join(paths.root, "supervisor.log"))}`);
    log(`--- the machine when it failed ---\n${await hostState()}`);
    await stopRig({ root });
    throw err;
  }
  log(`ready — base ${origins.base}, supervisor ${origins.supervisor}`);
  return { root, origins, pid: proc.pid };
}

/** The last lines of a log, its health-poll lines left out — they are most of
 *  it while a server fails to come up, and say nothing. */
async function logTail(file, lines = 40) {
  const text = await fs.readFile(file, "utf8").catch((err) => `(could not read ${file}: ${err.message})`);
  return text.split("\n").filter((l) => !/GET \/api\/health /.test(l)).slice(-lines).join("\n");
}

/** pkill -f; exit status 1 is "nothing matched" — the usual answer once the
 *  group kill worked. Any other failure is real. */
async function pkill(pattern) {
  await exec("pkill", ["-f", pattern]).catch((err) => {
    if (err?.code !== 1) throw err;
  });
}

/** Stop everything the rig started, remove its root, and PROVE the host is
 *  unchanged. A teardown that is not verified is a teardown that silently
 *  leaves branches behind — which is exactly what happened by hand. */
/** What the host looked like at a failed start: every Next/Supervisor process
 *  (state — `D` is stuck in I/O —, CPU, RSS, age) and memory with swap. A start
 *  that never answered its first health check (two in ~25 on 2026-10-19, where
 *  a healthy one answers in 0.5 s) left no record of why; this is the record. */
async function hostState() {
  const run = async (file, args) => {
    try {
      return (await exec(file, args, { timeout: 5_000 })).stdout.trim();
    } catch (err) {
      return `(${file} failed: ${err.message})`;
    }
  };
  const ps = await run("ps", ["-eo", "pid,ppid,stat,pcpu,rss,etime,args", "--sort=-rss"]);
  const ours = ps.split("\n").filter((l, i) => i === 0 || /next|supervisor\.mjs|npm/.test(l)).map((l) => l.slice(0, 180));
  return `${ours.join("\n")}\n${await run("free", ["-m"])}`;
}

/** End every process whose working directory is under `dir` — SIGTERM, then
 *  SIGKILL after `graceMs` — and wait until they are gone. Answers their pids.
 *  Linux's /proc; a process that vanishes while it is read is simply gone. */
export async function endProcessesUnder(dir, { graceMs = 5_000 } = {}) {
  const under = await fs.realpath(dir).catch((err) => {
    if (err?.code === "ENOENT") return null;
    throw err;
  });
  if (under === null) return [];
  const gone = (err) => err?.code === "ENOENT" || err?.code === "ESRCH";
  const living = async () => {
    const found = [];
    for (const entry of await fs.readdir("/proc")) {
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      let cwd;
      try {
        cwd = await fs.readlink(`/proc/${pid}/cwd`);
      } catch (err) {
        // Gone while we looked, or another user's process we may not read.
        if (gone(err) || err?.code === "EACCES") continue;
        throw err;
      }
      if (cwd === under || cwd.startsWith(under + path.sep)) found.push(pid);
    }
    return found;
  };
  const signal = (pids, sig) => {
    for (const pid of pids) {
      try {
        process.kill(pid, sig);
      } catch (err) {
        if (!gone(err)) throw err;
      }
    }
  };
  const waitGone = async (pids, ms) => {
    const until = Date.now() + ms;
    for (;;) {
      const left = (await living()).filter((p) => pids.includes(p));
      if (left.length === 0 || Date.now() >= until) return left;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const ended = await living();
  if (ended.length === 0) return [];
  log(`ending ${ended.length} process(es) still running in ${under}: ${ended.join(", ")}`);
  signal(ended, "SIGTERM");
  const stubborn = await waitGone(ended, graceMs);
  if (stubborn.length) {
    log(`killing ${stubborn.join(", ")}: still running ${graceMs} ms after SIGTERM`);
    signal(stubborn, "SIGKILL");
    const left = await waitGone(stubborn, 5_000);
    if (left.length) throw new Error(`processes ${left.join(", ")} survived SIGKILL in ${under}`);
  }
  return ended;
}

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
    // The Supervisor's process group first — it and the base server it owns.
    // No such group: the process alone. Already gone is fine; anything else
    // (not allowed) is not.
    try {
      process.kill(-rig.pid, "SIGTERM");
    } catch (groupErr) {
      if (groupErr?.code !== "ESRCH") throw groupErr;
      try {
        process.kill(rig.pid, "SIGTERM");
      } catch (err) {
        if (err?.code !== "ESRCH") throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  // Anything still bound to the rig's ports is the rig's to kill: it was
  // started from the rig's own repo path, so the match cannot catch a
  // developer's server.
  await pkill(`${paths.repo}.*supervisor.mjs`);
  await pkill(`next dev -p ${rig?.basePort ?? DEFAULT_BASE_PORT}`);
  // …and whatever still runs IN the root — a base server's `next-server`
  // orphaned by a Supervisor that died first matches neither — before the
  // directory it writes into is removed.
  await endProcessesUnder(paths.root);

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
