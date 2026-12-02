import http from "node:http";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { BASE_PORT, POOL_SIZE, HEALTH_TIMEOUT_MS, CANONICAL_DATA, PUBLIC_PORT, SPECS_ROOT, BEHIND_BASTION } from "./config.mjs";
import { state, previews, baseSupervision } from "./state.mjs";
import { log, slog } from "./log.mjs";

const exec = promisify(execFile);

// Injected by base.mjs at boot (setBaseExitHandler(restartBase)) — breaks the
// circular import that would otherwise exist between proc.mjs (spawns/kills
// processes) and base.mjs (owns the restart-on-crash policy for the base
// process specifically).
let onBaseUnexpectedExit = null;
export function setBaseExitHandler(fn) {
  onBaseUnexpectedExit = fn;
}

// "Occupied" means SOMETHING is listening on this port — not "something
// answered our HTTP GET." A raw TCP/WebSocket-only listener (e.g. a service's
// own daemon that never speaks plain HTTP, like Terminal's WebSocketServer)
// accepts the TCP connection but never sends a valid HTTP response, so the
// GET request just times out — which used to be misread as "nothing here,
// free" and let allocPreviewPort() hand that same port to a new preview
// build, which then failed with a real EADDRINUSE. Track the TCP-level
// connect event separately from the HTTP-level response: a successful TCP
// connect, even with no/garbled HTTP reply afterward, is occupied; only an
// outright connection refusal (nothing listening at all) is free.
export function probeOnce(port) {
  return new Promise((resolve) => {
    let connected = false;
    const r = http.get({ hostname: "127.0.0.1", port, path: "/", timeout: 3000 }, (res) => { res.resume(); resolve(true); });
    r.on("socket", (socket) => { socket.once("connect", () => { connected = true; }); });
    r.on("error", () => resolve(connected));
    r.on("timeout", () => { r.destroy(); resolve(connected); });
  });
}

// Lowest free preview port in (BASE_PORT, BASE_PORT+POOL_SIZE]. Skips ports
// held by a tracked version or anything foreign already listening
// (probe-before-bind).
export async function allocPreviewPort() {
  const used = new Set();
  if (state.base?.port) used.add(state.base.port);
  for (const p of previews.values()) if (p.port) used.add(p.port);
  for (let p = BASE_PORT + 1; p <= BASE_PORT + POOL_SIZE; p++) {
    if (used.has(p)) continue;
    if (await probeOnce(p)) continue;
    return p;
  }
  throw new Error(`no free preview port in pool ${BASE_PORT + 1}-${BASE_PORT + POOL_SIZE}`);
}

/** True when this exit was caused by us (Stop / promote swap / shutdown). Single-shot. */
export function consumeExpectedExit(v) {
  const expected = v.expectingExit === true;
  v.expectingExit = false;
  return expected;
}

export function describeExit(code, signal) {
  if (signal) return `signal ${signal}`;
  return `code ${code ?? "null"}`;
}

/**
 * Log a child server's exit with the SIGNAL included, not just the code.
 *
 * Why the signal matters: when the kernel OOM-kills `next dev`'s next-server
 * child, the parent `next dev` process exits with code 0 — so logging only
 * the code reports a clean shutdown for what was actually an out-of-memory
 * kill. That masked a real production OOM for 10 hours. A SIGKILL, or a
 * code-0 exit from a server that was healthy and serving, both get flagged
 * here.
 */
function recordExit(v, code, signal, expected) {
  const oomSuspected = signal === "SIGKILL" || (!expected && code === 0 && v.state === "ready");
  const isBase = v === state.base;
  const label = isBase ? "base" : `version "${v.role}"`;
  const detail = describeExit(code, signal);
  const suffix = oomSuspected
    ? " — SIGKILL or a clean exit from a serving process usually means the kernel OOM killer; check `dmesg` and the cgroup's memory.events oom_kill counter"
    : "";
  if (isBase) {
    baseSupervision.lastExit = { code: code ?? null, signal: signal ?? null, at: Date.now(), expected, oomSuspected };
  }
  slog(expected ? "info" : "error", "process", `${label} server exited (${detail})${expected ? ", as requested" : suffix}`, {
    branch: v.branch,
    versionLabel: isBase ? "base" : v.role,
    data: { code: code ?? null, signal: signal ?? null, expected, oomSuspected },
  });
}

// Shared exit-handling contract for any spawned Version process — reused by
// base.mjs's startBaseDevProc (a different spawn command, `npm run dev`
// instead of `npx next start`) so both paths react to crashes identically.
export function wireExitHandler(v) {
  v.proc.on("exit", (code, signal) => {
    const expected = consumeExpectedExit(v);
    recordExit(v, code, signal, expected);
    // An unexpected death of a running version must not keep routing traffic
    // to a dead port — mark it so pinnedVersion falls back to base.
    if (v.state === "ready") v.state = "stopped";
    else if (v.state === "building") {
      v.state = "failed";
      v.buildError = `preview process exited before becoming healthy (${describeExit(code, signal)})`;
    }
    if (!expected && v === state.base) onBaseUnexpectedExit?.(describeExit(code, signal));
  });
}

/** Where a Supervisor-owned Next server listens. Behind the Bastion: loopback
 *  only, so the container's public port — and its front door
 *  (front-door.mjs) — is the one way in; Next's default is every interface.
 *  The Supervisor always reaches its servers on 127.0.0.1. */
export function listenArgs(port) {
  return ["-p", String(port), ...(BEHIND_BASTION ? ["-H", "127.0.0.1"] : [])];
}

export function startProc(v) {
  v.proc = spawn("npx", ["next", "start", ...listenArgs(v.port)], {
    cwd: v.worktree,
    // BOS_CANONICAL_DATA lets a version persist cross-version state (e.g.
    // chat conversation metadata) to canonical data even when it runs on a
    // throwaway preview clone, so it survives Stop/promote. Explicit spec
    // root per role (020): previews read/write their own mounted store
    // worktrees (feature branch); base reads the canonical stores. Previews
    // must not seed stores — a seed commit would land on the feature branch.
    env: {
      ...process.env,
      PORT: String(v.port),
      BOS_DATA_DIR: v.dataDir,
      BOS_CANONICAL_DATA: CANONICAL_DATA,
      BOS_VERSION_LABEL: v.role,
      BOS_BASE_BRANCH: state.baseBranch,
      // EVERY server the Supervisor spawns must be supervisor-aware. This
      // keys off BOS_SUPERVISOR_URL: the service-WebSocket proxy path,
      // supervisor-backed git, and log shipping to the central store.
      BOS_SUPERVISOR_URL: `http://127.0.0.1:${PUBLIC_PORT}`,
      BOS_SPECS_ROOT: v.role === "preview" ? path.join(v.worktree, "specs") : SPECS_ROOT,
      ...(v.role === "preview" ? { BOS_SPECS_SEED: "0" } : {}),
      // A service entrypoint lives under dataDir()/user-marketplaces/<m>/items/<id>/services/,
      // not this checkout (v.worktree) — so a bare import like require("ws")
      // only resolves by directory-walk accident when dataDir() happens to be
      // nested under the checkout (true for base, false for every preview,
      // whose data clone is a sibling directory tree). NODE_PATH must be part
      // of THIS process's own initial env for Node to honor it at all — it is
      // read once at bootstrap (Module._initPaths()), so mutating
      // process.env.NODE_PATH later, or a worker_threads Worker's own per-
      // instance env, are both too late/too narrow; setting it here fixes
      // every require()/import() in this process AND every Worker it spawns
      // (which inherit process.env by default) in one place.
      NODE_PATH: process.env.NODE_PATH
        ? `${process.env.NODE_PATH}${path.delimiter}${path.join(v.worktree, "node_modules")}`
        : path.join(v.worktree, "node_modules"),
    },
    // Redirect Next.js stderr → supervisor stdout so Docker/Dokploy doesn't
    // classify normal request logs (which Next.js writes to stderr) as errors.
    stdio: ["inherit", "inherit", process.stdout],
    // detached: true puts the child in its own process group so stopProc can
    // kill the ENTIRE group (npx + its next-server child) via negative PID.
    // Without this, killing npx orphans the next process which keeps the port.
    detached: true,
  });
  wireExitHandler(v);
}

// How long a version gets to exit on SIGTERM before its whole process group is
// SIGKILLed, and how long to wait for the group to be gone after that.
const STOP_GRACE_MS = 5000;
const STOP_KILL_WAIT_MS = 10000;

/** Is any member of process group `pgid` still alive? EPERM means it exists
 *  but is not ours to signal — alive all the same. */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function waitUntil(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

// Stop a version's server and RESOLVE ONLY AFTER EVERY PROCESS OF IT HAS
// EXITED, so the port is free to rebind (critical when reusing the base port on
// promote) and nothing of the old version survives it.
//
// "Every process", not the one we spawned. `npx next start` is npm -> sh ->
// next-server in one process group (spawned `detached`), and the handle is the
// LEADER, npm. npm dies ~6 ms after SIGTERM; next-server shuts down GRACEFULLY
// — it waits for open requests to finish, and a browser's event stream through
// the proxy never finishes. Resolving on the leader's exit, with a SIGKILL
// backstop that checked the same dead leader, orphaned the server on every
// promote: the old base lived on holding the scheduler's daemon lock, so
// scheduled jobs ran pre-promote code, and kept its service workers running on
// the shared data. So: done means the leader has exited AND the group is
// empty; after the grace period the whole GROUP is SIGKILLed.
export async function stopProc(v) {
  const p = v?.proc;
  if (!p || p.killed || p.exitCode !== null || p.signalCode) { if (v) v.proc = null; return; }
  // Tell the exit handler this death is deliberate, so base supervision
  // does not treat a Stop / promote swap / shutdown as a crash and
  // respawn it.
  v.expectingExit = true;
  const pgid = p.pid;
  let leaderExited = false;
  p.once("exit", () => { leaderExited = true; });
  const signalGroup = (sig) => {
    try { process.kill(-pgid, sig); }
    catch { try { p.kill(sig); } catch { /* already gone — nothing left to signal */ } }
  };
  const gone = () => leaderExited && !groupAlive(pgid);

  signalGroup("SIGTERM");
  if (!(await waitUntil(gone, STOP_GRACE_MS))) {
    slog("warn", "process", `${v.role ?? "version"} did not exit within ${STOP_GRACE_MS}ms of SIGTERM — SIGKILL to its whole process group`, {
      data: { pgid, branch: v.branch ?? null, leaderExited },
    });
    signalGroup("SIGKILL");
    if (!(await waitUntil(gone, STOP_KILL_WAIT_MS))) {
      // Nothing outlives SIGKILL but a process stuck in uninterruptible I/O.
      // Stopping is never blocked on it (promote must be able to proceed), but
      // it is said loudly: a survivor here is the orphan this function exists
      // to prevent.
      slog("error", "process", `${v.role ?? "version"} process group ${pgid} is still alive ${STOP_KILL_WAIT_MS}ms after SIGKILL`, {
        data: { pgid, branch: v.branch ?? null, leaderExited },
      });
    }
  }
  v.proc = null;
}

export async function waitHealthy(port, v) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (v?.proc && (v.proc.exitCode !== null || v.proc.signalCode)) return false;
    if (v?.state === "failed" && v.buildError) return false;
    const ok = await new Promise((resolve) => {
      const r = http.get({ hostname: "127.0.0.1", port, path: "/api/health", timeout: 4000 }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => { try { resolve(JSON.parse(body).ok === true); } catch { resolve(false); } });
      });
      r.on("error", () => resolve(false));
      r.on("timeout", () => { r.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

// On supervisor restart any previously-spawned preview servers may still be
// listening on their pool ports (e.g. when the supervisor was SIGKILL'd). We
// probe each preview port and, for any that responds, find the owning PID
// via `ss -tlnp` (Linux) and send it SIGTERM (escalating to SIGKILL after
// 5s). Ports that don't respond are already free — nothing to do. BASE_PORT
// itself is NOT touched here; buildAndStartBase will start fresh there.
export async function reapOrphanedPreviewServers() {
  const reaped = [];
  for (let p = BASE_PORT + 1; p <= BASE_PORT + POOL_SIZE; p++) {
    if (!(await probeOnce(p))) continue; // nothing listening — free
    // Find PID(s) via `ss`. Output lines look like:
    //   LISTEN 0 511 *:<port> *:* users:(("next-server",pid=12345,fd=6))
    let pid = null;
    try {
      const { stdout } = await exec("ss", ["-tlnp", `sport = :${p}`], { maxBuffer: 256 * 1024 });
      const m = stdout.match(/pid=(\d+)/);
      if (m) pid = Number(m[1]);
    } catch {
      // ss not available or failed — fall back to fuser.
      try {
        const { stdout } = await exec("fuser", [`${p}/tcp`], { maxBuffer: 64 * 1024 });
        const m = stdout.trim().match(/\d+/);
        if (m) pid = Number(m[0]);
      } catch {
        // Neither tool found a PID for an occupied port — nothing more we
        // can determine; fall through and skip it (logged below).
      }
    }
    if (!pid) {
      log(`reap: port ${p} occupied but could not determine PID — skipping`);
      continue;
    }
    slog("warn", "reap", `reaping orphaned preview server on port ${p} (pid ${pid})`, { data: { port: p, pid } });
    try {
      process.kill(pid, "SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 5000));
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    } catch {
      // pid already gone by the time we got here — nothing to reap.
    }
    reaped.push({ port: p, pid });
  }
  if (reaped.length) log(`reaped ${reaped.length} orphaned preview server(s): ${reaped.map((r) => `port ${r.port} pid ${r.pid}`).join(", ")}`);
}
