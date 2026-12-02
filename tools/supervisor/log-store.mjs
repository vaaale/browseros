// BrowserOS Supervisor log store — the SINGLE writer of the central log store.
//
// Self-contained (Node built-ins only): the Supervisor is the trusted kernel and
// is NOT self-modified, so this must never import from src/. (specs/017-central-logging)
//
// Layout under <root>/logs:
//   timeline-<YYYY-MM-DD>.jsonl   global, time-ordered (THE complete picture; day-rotated)
//   sessions/<sessionId>.jsonl    per-session view (all sources interleaved)
//   builds/<branch>-<ts>.log      build stdout/stderr blobs (referenced from records)
//
// Records are appended, in arrival order, to BOTH the day timeline and (when a
// session is known) the session file — by this one process — so a complete timeline
// is a single-file read with no merging. `stream`/`versionLabel` are record FIELDS
// used for filtering, never separate files. All writes are serialized through one
// queue so concurrent appends never interleave.

import { promises as fs, createWriteStream } from "node:fs";
import path from "node:path";
import { redactSecrets } from "./redact.cjs";

const LEVELS = ["debug", "info", "warn", "error"];
const STREAMS = ["frontend", "backend", "supervisor"];
const MAX_LINE_BYTES = 64 * 1024; // hard cap per JSONL line

function z(n) { return String(n).padStart(2, "0"); }

/** `op`'s value, or `absent` when it failed because the file or directory is
 *  not there (yet). Any other failure is thrown: a log that cannot be READ is
 *  not a log with nothing in it. */
async function absentAs(op, absent) {
  try {
    return await op;
  } catch (err) {
    if (err?.code === "ENOENT") return absent;
    throw err;
  }
}
function dayStamp(d) { return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; }

export class LogStore {
  constructor(root, opts = {}) {
    this.dir = path.join(root, "logs");
    this.sessionsDir = path.join(this.dir, "sessions");
    this.buildsDir = path.join(this.dir, "builds");
    this.retentionDays = Number(opts.retentionDays) > 0 ? Number(opts.retentionDays) : 7;
    this.maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 512 * 1024 * 1024;
    this._queue = Promise.resolve(); // serialize all appends (single writer => no interleave)
    this._ready = fs.mkdir(this.sessionsDir, { recursive: true })
      .then(() => fs.mkdir(this.buildsDir, { recursive: true }))
      // console.error, not this store's own write() — logging a logging
      // failure through the thing that just failed would be circular. This
      // is the one place that failure can surface at all: every write below
      // silently no-ops once `_ready` never resolves cleanly.
      .catch((e) => console.error("[log-store] failed to create log directories:", e?.message || e));
  }

  // Restrict a session id / branch to a safe single filename component.
  _safe(name) {
    return (String(name || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128)) || "_";
  }

  _dayFile(ts) {
    return path.join(this.dir, `timeline-${dayStamp(new Date(ts))}.jsonl`);
  }

  // Canonicalize an incoming (possibly untrusted) record, its secrets redacted.
  // `defaults` fills fields the emitter omitted (e.g. a session id from the
  // request header).
  _normalize(rec, defaults) {
    const r = rec && typeof rec === "object" ? rec : {};
    const now = Date.now();
    const out = {
      ts: typeof r.ts === "number" && isFinite(r.ts) ? r.ts : now,
      rxts: now, // server receipt time — guards against emitter clock skew
      level: LEVELS.includes(r.level) ? r.level : "info",
      stream: STREAMS.includes(r.stream) ? r.stream : (defaults.stream || "backend"),
      component: String(r.component ?? defaults.component ?? "").slice(0, 200),
      msg: String(r.msg ?? "").slice(0, 8000),
    };
    const sessionId = r.sessionId ?? defaults.sessionId;
    if (sessionId) out.sessionId = String(sessionId).slice(0, 200);
    const versionLabel = r.versionLabel ?? defaults.versionLabel;
    if (versionLabel) out.versionLabel = String(versionLabel).slice(0, 40);
    if (r.branch) out.branch = String(r.branch).slice(0, 200);
    if (r.conversation) out.conversation = String(r.conversation).slice(0, 200);
    if (r.buildLog) out.buildLog = String(r.buildLog).slice(0, 300);
    if (r.data !== undefined) out.data = r.data;
    if (r.err) {
      out.err = {
        message: String(r.err.message ?? r.err).slice(0, 4000),
        ...(r.err.stack ? { stack: String(r.err.stack).slice(0, 8000) } : {}),
      };
    }
    // Before it is stored, never after (FR-005): a secret-named key's value
    // and a URL's userinfo, anywhere in the record.
    return redactSecrets(out);
  }

  _enqueue(fn) {
    this._queue = this._queue.then(fn).catch((e) => console.error("[log-store] write failed:", e?.message || e));
    return this._queue;
  }

  // Append one record. Never throws (the kernel must not crash on a logging error).
  write(rec, defaults = {}) {
    const out = this._normalize(rec, defaults || {});
    let line;
    try { line = JSON.stringify(out); }
    catch (err) {
      // `data` the caller handed over cannot be serialised (a cycle, a BigInt):
      // the record is kept, without it, and says why.
      line = JSON.stringify({ ts: out.ts, rxts: out.rxts, level: "warn", stream: out.stream, component: out.component, msg: `[unserializable log record: ${err?.message || err}]` });
    }
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) line = line.slice(0, MAX_LINE_BYTES);
    line += "\n";
    return this._enqueue(async () => {
      await this._ready;
      await fs.appendFile(this._dayFile(out.ts), line);
      if (out.sessionId) await fs.appendFile(path.join(this.sessionsDir, this._safe(out.sessionId) + ".jsonl"), line);
    });
  }

  writeBatch(records, defaults = {}) {
    if (!Array.isArray(records)) return Promise.resolve();
    let last = Promise.resolve();
    for (const r of records.slice(0, 2000)) last = this.write(r, defaults);
    return last;
  }

  // Open a build-log blob + an append stream to receive its stdout/stderr.
  // `relPath` is what callers store in a record's `buildLog` field.
  openBuildLog(branch) {
    const name = `${this._safe(branch)}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
    const file = path.join(this.buildsDir, name);
    return { file, relPath: path.posix.join("builds", name), stream: createWriteStream(file, { flags: "a" }) };
  }

  // Read a time-ordered slice. With `session`, reads that session's file; otherwise
  // the recent day timelines. Filters: stream, level (minimum), component and
  // conversation (case-insensitive substrings), since (ms), limit — the SAME
  // contract as src/lib/logging/local-reader.ts, the no-Supervisor reader.
  async query({ session, stream, level, component, conversation, since, limit } = {}) {
    await this._ready;
    const cap = Number(limit) > 0 ? Number(limit) : 1000;
    const minLevel = LEVELS.indexOf(level);
    const componentQ = component ? String(component).toLowerCase() : "";
    const conversationQ = conversation ? String(conversation).toLowerCase() : "";
    let files;
    if (session) {
      files = [path.join(this.sessionsDir, this._safe(session) + ".jsonl")];
    } else {
      const entries = (await absentAs(fs.readdir(this.dir), [])) ?? [];
      files = entries.filter((f) => f.startsWith("timeline-") && f.endsWith(".jsonl")).sort().slice(-7).map((f) => path.join(this.dir, f));
    }
    const out = [];
    for (const f of files) {
      // A file not written yet (a session that logged nothing) holds no
      // records; one that cannot be READ is an error, not an empty day.
      const content = await absentAs(fs.readFile(f, "utf8"), "");
      for (const ln of content.split("\n")) {
        if (!ln) continue;
        let rec;
        try {
          rec = JSON.parse(ln);
        } catch (err) {
          // A torn line — the tail of a write a crash cut short. Skipped.
          if (err instanceof SyntaxError) continue;
          throw err;
        }
        if (stream && rec.stream !== stream) continue;
        if (minLevel > 0 && LEVELS.indexOf(rec.level) < minLevel) continue;
        if (componentQ && !String(rec.component ?? "").toLowerCase().includes(componentQ)) continue;
        if (conversationQ && !String(rec.conversation ?? "").toLowerCase().includes(conversationQ)) continue;
        if (since && rec.ts < since) continue;
        out.push(rec);
      }
    }
    out.sort((a, b) => (a.ts - b.ts) || (a.rxts - b.rxts));
    return out.slice(-cap);
  }

  async listSessions(limit = 200) {
    await this._ready;
    const entries = await absentAs(fs.readdir(this.sessionsDir, { withFileTypes: true }), []);
    const sessions = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      // Pruned between the listing and here: gone, so not listed.
      const st = await absentAs(fs.stat(path.join(this.sessionsDir, e.name)), null);
      if (st) sessions.push({ id: e.name.replace(/\.jsonl$/, ""), size: st.size, mtime: st.mtimeMs });
    }
    sessions.sort((a, b) => b.mtime - a.mtime);
    return sessions.slice(0, limit);
  }

  // Prune by age then total size. Never removes a file that is currently being
  // written (today's timeline, or anything touched in the last 10 minutes).
  async prune() {
    await this._ready;
    const now = Date.now();
    const ageCutoff = now - this.retentionDays * 86_400_000;
    const activeCutoff = now - 10 * 60_000;
    const todayTimeline = `timeline-${dayStamp(new Date(now))}.jsonl`;
    const dirs = [this.dir, this.sessionsDir, this.buildsDir];
    const all = [];
    for (const d of dirs) {
      const entries = await absentAs(fs.readdir(d, { withFileTypes: true }), []);
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (d === this.dir && e.name === todayTimeline) continue;
        const full = path.join(d, e.name);
        const st = await absentAs(fs.stat(full), null); // removed since the listing
        if (!st) continue;
        if (st.mtimeMs >= activeCutoff) continue; // skip likely-active files
        all.push({ full, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
    // Age prune.
    let survivors = [];
    for (const f of all) {
      if (f.mtimeMs < ageCutoff) {
        await fs.rm(f.full, { force: true }).catch((e) => console.error(`[log-store] failed to prune ${f.full}:`, e?.message || e));
      } else survivors.push(f);
    }
    // Size prune (oldest first) until under the cap.
    let total = survivors.reduce((s, f) => s + f.size, 0);
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of survivors) {
      if (total <= this.maxBytes) break;
      await fs.rm(f.full, { force: true }).catch((e) => console.error(`[log-store] failed to prune ${f.full}:`, e?.message || e));
      total -= f.size;
    }
  }
}
