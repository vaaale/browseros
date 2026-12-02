import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { PIN_COOKIE } from "./config.mjs";
import { requireFeatureBranch } from "./gitutil.mjs";
import { state, previews, baseSupervision } from "./state.mjs";
import { getLogStore, getLogHealth, log, slog } from "./log.mjs";
import { probeOnce } from "./proc.mjs";
import {
  liveBranch,
  listBranches,
  previewChanges,
  beginPreview,
  buildPreview,
  activate,
  discardPreview,
  stopPreview,
  resumePreview,
  provisionPreview,
} from "./preview.mjs";
import { promote } from "./promote.mjs";
import { redeployBaseToHead } from "./base.mjs";
import { startJob, getJob } from "./promote-jobs.mjs";
import { pushNow } from "./push.mjs";
import { relinkMovedItem } from "./data-migrations.mjs";
import { provisionWorkspace, commitWorkspace, mergeWorkspace, discardWorkspace } from "./workspace.mjs";
import { SERVICE_ANSWER_HEADERS, sandboxServiceHeaders } from "./service-sandbox.mjs";

async function publicState() {
  const pick = async (v) =>
    v ? { role: v.role, branch: await liveBranch(v), port: v.port, state: v.state, commit: v.commit, reused: !!v.reused, ...(v.buildError ? { buildError: v.buildError } : {}), ...(v.buildLog ? { buildLog: v.buildLog } : {}), ...(v.devopsConversationId ? { devopsConversationId: v.devopsConversationId } : {}), ...(v.conflictSessionId ? { conflictSessionId: v.conflictSessionId } : {}) } : null;
  const b = await pick(state.base);
  const ps = await Promise.all([...previews.values()].map(pick));
  return { base: b, previews: ps, baseBranch: state.baseBranch };
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Resolve which running version serves this request. The pin cookie holds a
// branch name; it is only honored while that preview is "ready" (a
// still-building or stopped preview falls back to base, never a 502).
export function pinnedVersion(req) {
  const pin = parseCookies(req)[PIN_COOKIE];
  if (!pin || pin === "base") return state.base;
  const p = previews.get(pin);
  if (p && p.state === "ready") return p;
  return state.base;
}

/** A request body the client got wrong — answered with its status, never read
 *  as an empty body. (Resolving `{}` for a body that is not JSON ran the
 *  requested operation with DEFAULT arguments.) */
class BodyError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** Parse a collected body: empty is `{}`; anything else must be JSON. */
function parseBody(b) {
  if (!b) return {};
  try {
    return JSON.parse(b);
  } catch (err) {
    throw new BodyError(`invalid JSON body: ${err.message}`, 400);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("error", reject);
    req.on("end", () => {
      try {
        resolve(parseBody(b));
      } catch (err) {
        reject(err);
      }
    });
  });
}

// Like readBody but caps the payload (log ingestion is the only large body we
// accept). An oversized body is refused (413) — it used to be dropped and
// acknowledged as an empty batch.
function readBodyCapped(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let b = "";
    let over = false;
    req.on("data", (c) => { if (over) return; b += c; if (b.length > maxBytes) { over = true; b = ""; } });
    req.on("error", reject);
    req.on("end", () => {
      if (over) return reject(new BodyError(`body larger than ${maxBytes} bytes`, 413));
      try {
        resolve(parseBody(b));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Read a body for a handler, answering a client error itself. Returns
 *  `undefined` when it already responded. */
async function bodyOrRespond(res, read) {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof BodyError)) throw err;
    sendJson(res, { ok: false, error: err.message }, err.status);
    return undefined;
  }
}

function sendJson(res, obj, status = 200, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(body);
}

/** `answerHeaders`: what the relayed answer's headers become (default: the
 *  upstream's, verbatim) — a service's answers are sandboxed through it. */
export function proxyTo(port, req, res, overridePath, answerHeaders = (headers) => headers) {
  const up = http.request(
    { hostname: "127.0.0.1", port, path: overridePath ?? req.url, method: req.method, headers: req.headers },
    (upRes) => { res.writeHead(upRes.statusCode || 502, answerHeaders(upRes.headers)); upRes.pipe(res); },
  );
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, answerHeaders({ "content-type": "text/html" }));
    res.end(
      `<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;background:#0f1117;color:#e8eaf0;padding:40px;line-height:1.6">` +
        `<h2>This BrowserOS version isn't responding</h2>` +
        `<p>The Supervisor could not reach the upstream on port ${port}: <code>${e.message}</code>.</p>` +
        `<p>In <b>reuse</b> mode base proxies to an existing server — make sure <code>npm run dev</code> is running on that port. ` +
        `Or use <b>full</b> mode (omit <code>BOS_ACTIVE_REUSE_PORT</code>) so the Supervisor builds and serves it.</p>` +
        `<p>Control surface: <a href="/__supervisor" style="color:#a9c4ff">/__supervisor</a></p></body>`,
    );
  });
  req.pipe(up);
}

// Shared upgrade-forwarding: relay a WebSocket handshake + the two-way pipe
// to an upstream on 127.0.0.1:<port>. Used both for the pinned version's own
// socket (HMR) and for a service's own socket (proxyServiceUpgrade below).
export function forwardUpgrade(port, req, clientSocket, head) {
  const up = http.request({ hostname: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers });
  up.on("upgrade", (upRes, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || "Switching Protocols"}`];
    for (const [k, v] of Object.entries(upRes.headers)) {
      for (const vv of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${vv}`);
    }
    clientSocket.write(lines.join("\r\n") + "\r\n\r\n");
    if (upHead?.length) clientSocket.write(upHead);
    if (head?.length) upSocket.write(head);
    upSocket.pipe(clientSocket);
    clientSocket.pipe(upSocket);
    const close = () => { upSocket.destroy(); clientSocket.destroy(); };
    upSocket.on("error", close);
    clientSocket.on("error", close);
    upSocket.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upSocket.destroy());
  });
  up.on("error", (e) => {
    log(`ws upgrade to 127.0.0.1:${port}${req.url} failed: ${e.code || e.message}`);
    clientSocket.destroy();
  });
  up.end();
}

// Proxy a service's own traffic — WebSocket upgrade or plain HTTP — through
// the Supervisor's already-exposed, already-TLS-terminated PUBLIC_PORT.
// user-specs/002-service-daemons services bind their own internal port,
// which isn't reachable directly once BOS is deployed behind a reverse
// proxy (only PUBLIC_PORT is exposed/TLS-terminated there). Resolves the
// actual bound port from the pinned version's own
// dataDir()/system/config/<id>/runtime.json (written by ServiceManager.ts
// after the service's `bound` IPC message) — same per-version routing as
// the HMR case, so a preview's own services are reached, not always base's.
//
// The "system" segment is load-bearing: a service's live config is
// BOS-owned state under <dataDir>/system/config/<id>/, NOT
// <dataDir>/config/<id>/ (which holds unrelated top-level JSON:
// plugins.json, marketplaces.json, …).
async function resolveServicePort(req, serviceId, kind) {
  const v = pinnedVersion(req);
  if (!v) {
    log(`service ${kind} ${serviceId}: no version resolved for this request`);
    return null;
  }
  const runtimePath = path.join(v.dataDir, "system", "config", serviceId, "runtime.json");
  let port;
  try {
    const raw = await fs.readFile(runtimePath, "utf8");
    port = JSON.parse(raw).port;
  } catch (e) {
    log(`service ${kind} ${serviceId}: cannot read ${runtimePath} (${e.code || e.message}); is the service running?`);
    return null;
  }
  if (typeof port !== "number") {
    log(`service ${kind} ${serviceId}: ${runtimePath} has no numeric port (got ${JSON.stringify(port)})`);
    return null;
  }
  return port;
}

// WS case: only reachable mid-upgrade, where there is no response object to
// carry an error code — a silent destroy() here is indistinguishable from a
// hung network, so resolveServicePort's log is the only diagnostic.
export async function proxyServiceUpgrade(serviceId, req, clientSocket, head) {
  const port = await resolveServicePort(req, serviceId, "ws");
  if (port == null) return clientSocket.destroy();
  forwardUpgrade(port, req, clientSocket, head);
}

// Plain-HTTP case: the non-upgrade counterpart, and what makes a service's
// own protocol reachable through the Supervisor even when that protocol
// isn't a WebSocket and isn't expressible as a Next.js route handler at all
// (e.g. WebDAV's PROPFIND/MKCOL/COPY/MOVE). `subPath` is the request path
// with the `/__supervisor/services/<id>` prefix already stripped (plus the
// original query string).
//
// Every answer is sandboxed (service-sandbox.mjs): this path is BOS's origin.
export async function proxyServiceHttp(serviceId, subPath, req, res) {
  const port = await resolveServicePort(req, serviceId, "http");
  if (port == null) {
    res.writeHead(502, { "Content-Type": "text/plain", ...SERVICE_ANSWER_HEADERS });
    res.end(`Service "${serviceId}" is not running or not installed.`);
    return;
  }
  proxyTo(port, req, res, subPath, sandboxServiceHeaders);
}

export async function handleControl(req, res, sub) {
  const sessionId = typeof req.headers["x-bos-session"] === "string" ? req.headers["x-bos-session"] : undefined;

  // --- central log store: ingestion (frontend + backend ship here) + reads (viewer) ---
  if (sub === "logs" && req.method === "POST") {
    const payload = await bodyOrRespond(res, () => readBodyCapped(req, 2 * 1024 * 1024));
    if (payload === undefined) return;
    const records = payload && Array.isArray(payload.records) ? payload.records : (Array.isArray(payload) ? payload : []);
    await getLogStore().writeBatch(records, { stream: "frontend", ...(sessionId ? { sessionId } : {}) });
    return sendJson(res, { ok: true, n: Array.isArray(records) ? records.length : 0 });
  }
  if (sub === "logs" && req.method === "GET") {
    const q = new URL(req.url, "http://localhost").searchParams;
    if (q.get("sessions") === "1") return sendJson(res, { ok: true, sessions: await getLogStore().listSessions() });
    const records = await getLogStore().query({
      session: q.get("session") || undefined,
      stream: q.get("stream") || undefined,
      level: q.get("level") || undefined,
      component: q.get("component") || undefined,
      conversation: q.get("conversation") || undefined,
      since: q.get("since") ? Number(q.get("since")) : undefined,
      limit: q.get("limit") ? Number(q.get("limit")) : undefined,
    });
    return sendJson(res, { ok: true, records });
  }
  // --- real health, for the bastion's System Monitor -------------------------
  // "Container is running" says nothing about whether BOS is serving: the
  // Supervisor is PID 1, so it stays up when the base server dies. This
  // reports the truth — a live PROBE of base plus the supervision counters
  // (and this refactor's own log-health counters) — so the bastion can
  // distinguish "up" from "actually working".
  if (req.method === "GET" && sub === "health") {
    const proc = state.base?.proc ?? null;
    const procAlive = !!proc && proc.exitCode === null && !proc.signalCode;
    const serving = state.base ? await probeOnce(state.base.port) : false;
    const mem = process.memoryUsage();
    return sendJson(res, {
      ok: serving,
      serving,
      base: state.base
        ? {
            state: state.base.state,
            port: state.base.port,
            branch: state.base.branch ?? null,
            commit: state.base.commit ?? null,
            dev: !!state.base.dev,
            reused: !!state.base.reused,
            owned: !state.base.reused,
            pid: proc?.pid ?? null,
            procAlive,
            buildError: state.base.buildError || null,
          }
        : null,
      supervision: { ...baseSupervision },
      logHealth: getLogHealth(),
      previews: [...previews.values()].map((p) => ({ branch: p.branch, port: p.port, state: p.state, procAlive: !!p.proc && p.proc.exitCode === null })),
      supervisor: {
        pid: process.pid,
        uptimeSeconds: Math.round(process.uptime()),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
      baseBranch: state.baseBranch,
    });
  }
  if (req.method === "GET" && (sub === "" || sub === "state" || sub === "branches" || sub === "preview-changes" || sub === "next-changes" || sub === "promote-status")) {
    if (sub === "") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(controlPage()); return; }
    if (sub === "branches") return sendJson(res, { ok: true, branches: await listBranches(), base: state.baseBranch });
    if (sub === "preview-changes" || sub === "next-changes") {
      const branch = new URL(req.url, "http://localhost").searchParams.get("branch") || undefined;
      return sendJson(res, await previewChanges(branch));
    }
    // ANY background job's state (promote-jobs.mjs) — a promote's or a base
    // redeploy's. The name predates redeploys and stays: the Supervisor does
    // not hot-reload, so new BOS code can be polling an older Supervisor.
    if (sub === "promote-status") {
      const jobId = new URL(req.url, "http://localhost").searchParams.get("jobId") || "";
      const job = jobId && getJob(jobId);
      if (!job) return sendJson(res, { ok: false, error: "unknown or expired job" }, 404);
      if (job.status === "running") return sendJson(res, { ok: true, status: "running" });
      if (job.status === "done") return sendJson(res, { ok: true, status: "done", ...job.result });
      return sendJson(res, {
        ok: false,
        status: "failed",
        error: job.error,
        ...(job.sessionId ? { sessionId: job.sessionId } : {}),
        ...(job.devopsConversationId ? { devopsConversationId: job.devopsConversationId } : {}),
      });
    }
    // state — include which version THIS session is being served (the pin
    // cookie), so the toolbar can tell "you're viewing the preview" from "a
    // preview exists but you're still on base".
    const st = await publicState();
    const sv = pinnedVersion(req);
    return sendJson(res, { ...st, serving: sv ? { role: sv.role, branch: await liveBranch(sv) } : null });
  }
  const body = await bodyOrRespond(res, () => readBody(req));
  if (body === undefined) return;
  slog("info", `control:${sub}`, `${sub} requested`, { ...(sessionId ? { sessionId } : {}), ...(body && Object.keys(body).length ? { data: body } : {}) });
  const clearPin = { "Set-Cookie": `${PIN_COOKIE}=; Path=/; Max-Age=0` };
  try {
    if (sub === "pin" && req.method === "POST") {
      const v = String(body.version || "base");
      const branch = String(body.branch || "");
      if (v === "base") return sendJson(res, { ok: true, pinned: "base" }, 200, clearPin);
      if (branch) {
        requireFeatureBranch(branch, state.baseBranch);
        const p = previews.get(branch);
        if (p && p.state === "ready") {
          return sendJson(res, { ok: true, pinned: branch }, 200, { "Set-Cookie": `${PIN_COOKIE}=${encodeURIComponent(branch)}; Path=/; HttpOnly` });
        }
        // If the preview is stopped, resume its server (no rebuild) then pin.
        if (p && p.state === "stopped") {
          await resumePreview(branch);
          if (p.state === "ready") {
            return sendJson(res, { ok: true, pinned: branch }, 200, { "Set-Cookie": `${PIN_COOKIE}=${encodeURIComponent(branch)}; Path=/; HttpOnly` });
          }
          return sendJson(res, { ok: false, error: `preview resume failed (state: ${p.state})` }, 400);
        }
        return sendJson(res, { ok: false, error: `preview for "${branch}" is not ready (state: ${p?.state || "absent"})` }, 400);
      }
      return sendJson(res, { ok: false, error: `branch required to pin` }, 400);
    }
    if (sub === "begin" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      const v = await beginPreview(branch);
      // `dataDir` (the preview's data clone) is where the branch's marketplace
      // worktree is mounted (coupled-repos.mjs's coupledReposFor). BOS needs it
      // to resolve an ITEM-owned spec store on this branch —
      // `<dataDir>/user-marketplaces/<m>/items/<id>/spec` — which lives in a different
      // repo from the `<worktree>/specs/<store>` mounts and so can't be
      // derived from `worktree`.
      // `baseWarning` rides along for the same reason `mountErrors` does: the
      // call SUCCEEDED, but something the caller would want to know went wrong
      // on the way — here, the branch was cut from a stale local base because
      // the remote could not be refreshed. Dropping it here would make that
      // invisible to the only party that can judge whether it matters.
      return sendJson(res, {
        ok: true,
        branch: v.branch,
        worktree: v.worktree,
        dataDir: v.dataDir,
        ...(v.mountErrors ? { mountErrors: v.mountErrors } : {}),
        ...(v.baseWarning ? { baseWarning: v.baseWarning } : {}),
        // Same contract, different failure: the data clone silently fell back
        // to a full copy of the data dir. Invisible per-branch, ruinous in
        // aggregate — it belongs in the caller's result, not only the log.
        ...(v.cloneWarning ? { cloneWarning: v.cloneWarning } : {}),
      });
    }
    if (sub === "build" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      // Not `previews.get(branch) || …`: a preview REGISTERED by
      // restorePreviews but not yet materialized is in the map with
      // `worktree: null`, so the short-circuit would skip the provisioning
      // this build depends on. provisionPreview is the idempotent way to ask.
      const p = await provisionPreview(branch);
      const st = await buildPreview(branch, { sessionId });
      return sendJson(res, { ok: st === "ready", state: st, ...(p.buildError ? { error: p.buildError } : {}), ...(p.buildLog ? { buildLog: p.buildLog } : {}) });
    }
    if (sub === "activate" && req.method === "POST") {
      const branch = String(body.branch || "");
      const result = await activate(branch, { sessionId });
      const cookie = !branch || branch === state.baseBranch ? clearPin : {};
      return sendJson(res, { ok: true, ...result }, 200, cookie);
    }
    if (sub === "promote" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      // Runs in the background — see promote-jobs.mjs's own doc comment for
      // why: a promote can take minutes, and blocking this response for the
      // whole duration is exactly what a reverse proxy in front of BOS times
      // out on. The client polls "promote-status" with the returned jobId.
      //
      // Deliberately NOT clearPin here (unlike every other route above/below
      // that mutates the pin). The old synchronous promote only ever sent
      // clearPin once promote() had ALREADY fully finished — including
      // base's rebuild-and-restart, which takes it OFFLINE for the whole
      // rebuild. Sending clearPin on THIS immediate response would switch
      // the browser to base before promote() has done any real work, right
      // as base is about to go down for that same rebuild — exactly the
      // "ECONNREFUSED" a user then hits. The client (promoteAndWait in
      // client.ts) clears the pin itself, once polling confirms the job is
      // actually done.
      const jobId = startJob(() => promote(branch));
      return sendJson(res, { ok: true, jobId });
    }
    // Base's checkout moved under it without a promote — a Settings →
    // Repositories Pull of BrowserOS's own source — so make base SERVE that
    // commit (base.mjs's redeployBaseToHead). Called by the browser, not by
    // base's own Next process: this stops base, and must not stop the server
    // that is still answering the request that asked for it. A rebuild takes
    // minutes, so it is a background job, polled via "promote-status" like promote.
    if (sub === "base/redeploy" && req.method === "POST") {
      const jobId = startJob(() => redeployBaseToHead());
      return sendJson(res, { ok: true, jobId });
    }
    // stop = stop the preview server but KEEP worktree + branch (can resume
    // via /pin). Order matters: clear the pin (→ switch to base) BEFORE
    // killing the preview process, so the user is never routed to a dead
    // port. The response (with clearPin) is sent immediately; stopPreview
    // runs in the background.
    if (sub === "stop" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      sendJson(res, { ok: true }, 200, clearPin);
      void stopPreview(branch).catch((e) => slog("error", "control:stop", `background stop failed: ${String(e?.message || e)}`, { ...(sessionId ? { sessionId } : {}) }));
      return;
    }
    // discard = destroy everything including the feature branch.
    if (sub === "discard" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      const { warnings } = await discardPreview(branch);
      return sendJson(res, { ok: true, ...(warnings.length ? { warnings } : {}) }, 200, clearPin);
    }
    if (sub === "push" && req.method === "POST") return sendJson(res, { ok: true, ...(await pushNow()) });
    // 071 FR-107: an item moved between the user's marketplaces — point the
    // data clones' install links that still lead to its old folder at the new
    // one. Both paths are checked to be inside the user's marketplaces.
    if (sub === "items/relink" && req.method === "POST") {
      try {
        return sendJson(res, { ok: true, relinked: await relinkMovedItem(String(body.from || ""), String(body.to || "")) });
      } catch (e) {
        return sendJson(res, { ok: false, error: e?.message || String(e) }, 400);
      }
    }

    // --- project workspaces (053) ------------------------------------------
    //
    // A SEPARATE entry point, not a flag on the routes above, and that is the
    // whole mechanism: `requireFeatureBranch` refuses `prj/*` everywhere above,
    // `requireProjectBranch` refuses `bos/*` everywhere here, and neither can
    // be loosened to admit the other's branches. A project branch is therefore
    // excluded from preview provisioning, build, promote, pin, restoration and
    // reclamation by INABILITY rather than by an allow-list at four call sites
    // — the shape that let a branch correctly scoped to a project still get a
    // BrowserOS worktree, a data clone and two `next build` runs.
    if (sub === "workspace/begin" && req.method === "POST") {
      const branch = String(body.branch || "");
      const repoId = String(body.repoId || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      if (!repoId) return sendJson(res, { ok: false, error: "repoId required — a project branch names the repository it belongs to" }, 400);
      const w = await provisionWorkspace(branch, repoId);
      // `worktree` and nothing else. There is no dataDir, no port and no build
      // state to report, because a workspace has none: a project is driven, not
      // hosted (FR-002d).
      return sendJson(res, { ok: true, branch: w.branch, repoId: w.repoId, worktree: w.worktree });
    }
    if (sub === "workspace/commit" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      const result = await commitWorkspace(branch, body.repoId ? String(body.repoId) : undefined);
      return sendJson(res, { ok: true, branch, ...result });
    }
    if (sub === "workspace/merge" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      const result = await mergeWorkspace(branch, body.repoId ? String(body.repoId) : undefined);
      // `ok` tracks "the request was handled"; `merged` tracks "the work
      // landed". A refused merge (a conflict, an absent ref) is a complete,
      // successful answer to the question asked — and must not read as a merge.
      return sendJson(res, { ok: true, branch, ...result });
    }
    if (sub === "workspace/discard" && req.method === "POST") {
      const branch = String(body.branch || "");
      if (!branch) return sendJson(res, { ok: false, error: "branch required" }, 400);
      const { warnings } = await discardWorkspace(branch, body.repoId ? String(body.repoId) : undefined);
      return sendJson(res, { ok: true, ...(warnings.length ? { warnings } : {}) });
    }
  } catch (e) {
    const msg = String(e.message || e);
    slog("error", `control:${sub}`, `${sub} failed: ${msg}`, { ...(sessionId ? { sessionId } : {}), err: { message: msg } });
    return sendJson(res, { ok: false, error: msg }, 500);
  }
  return sendJson(res, { ok: false, error: "unknown control endpoint" }, 404);
}

function controlPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>BrowserOS Supervisor</title>
<style>body{font:14px system-ui;background:#0f1117;color:#e8eaf0;margin:0;padding:24px}h1{font-size:16px}
button{font:13px system-ui;margin:2px;padding:6px 10px;border:1px solid #2a2d36;background:#1b1e27;color:#e8eaf0;border-radius:6px;cursor:pointer}
button:hover{background:#262a35}pre{background:#0b0d12;border:1px solid #2a2d36;border-radius:8px;padding:12px;overflow:auto}
.row{margin:8px 0}</style></head><body>
<h1>BrowserOS Supervisor</h1>
<p>Version-independent control surface. Always reachable even if a BOS version's UI is broken.</p>
<div class="row">
  <button onclick="branchAct('pin',{version:'preview'})">Preview branch</button>
  <button onclick="act('pin',{version:'base'})">Back to base</button>
</div>
<div class="row">
  <button onclick="branchAct('activate')">Build/start branch</button>
  <button onclick="branchAct('build')">Retry build</button>
  <button onclick="branchAct('promote')">Promote</button>
  <button onclick="branchAct('stop')">Stop (keep branch)</button>
  <button onclick="branchAct('discard')">Discard (delete branch)</button>
  <button onclick="act('push')">Push to remote</button>
  <button onclick="refresh()">Refresh</button>
</div>
<pre id="state">loading…</pre>
<script>
async function refresh(){const r=await fetch('/__supervisor/state');document.getElementById('state').textContent=JSON.stringify(await r.json(),null,2);}
async function act(p,b){const r=await fetch('/__supervisor/'+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});const j=await r.json();if(j.pinned!==undefined){location.href='/';return;}alert(JSON.stringify(j));refresh();}
function branchAct(p,b){const branch=prompt('Feature branch (bos/<kebab-name>)');if(!branch)return;act(p,Object.assign({},b||{},{branch}));}
refresh();
</script></body></html>`;
}
