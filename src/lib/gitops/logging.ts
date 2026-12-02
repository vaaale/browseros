import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createWriteStream, type WriteStream } from "node:fs";
import { dataDir } from "@/os/data-dir";
import { logger } from "@/lib/logging";
// The one log redaction — the Supervisor's store and BOS's local sink use it too.
import { isSecretKey, redactSecrets } from "../../../tools/supervisor/redact.cjs";
import { redactHeldSecrets } from "@/lib/config/secret-values";

// GitLogger — structured logger for all git operations. Writes JSONL to
// data/logs/git-ops.log with rotation and the one log redaction (URL userinfo,
// secret-named values — tools/supervisor/redact.cjs — and the value of every
// secret BOS holds, src/lib/config/secret-values.ts). Also forwards warn+ to the central BOS logger so entries appear
// in the Logs viewer.

export type GitLogLevel = "debug" | "info" | "warn" | "error" | "critical";

export interface GitLogError {
  code: string;
  message: string;
  suggestion?: string;
}

export interface GitLogEntry {
  op: string;
  repoPath?: string;
  remote?: string;
  provider?: string;
  user?: string;
  durationMs?: number;
  success?: boolean;
  error?: GitLogError;
}

interface FullLogRecord {
  ts: string;
  level: GitLogLevel;
  op: string;
  repoPath?: string;
  remote?: string;
  provider?: string;
  user?: string;
  durationMs?: number;
  success?: boolean;
  error?: GitLogError;
}

// Max size per log file before rotation (10 MB).
const MAX_FILE_SIZE = 10 * 1024 * 1024;
// Retention period in ms (7 days).
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const CONSOLE_LEVELS: GitLogLevel[] = ["warn", "error", "critical"];
const LEVEL_ORDER: GitLogLevel[] = ["debug", "info", "warn", "error", "critical"];

function levelRank(l: GitLogLevel): number {
  return LEVEL_ORDER.indexOf(l);
}

function gitLogsDir(): string {
  return path.join(dataDir(), "logs");
}

function gitLogFile(): string {
  return path.join(gitLogsDir(), "git-ops.log");
}

function isSensitiveValue(v: unknown): boolean {
  if (typeof v !== "string") return false;
  // Reject keys that look like PEM-encoded data or long hex/base64 tokens.
  if (v.includes("BEGIN ") && v.includes("PRIVATE KEY")) return true;
  if (/^(ghp_|gho_|glpat-|xoxb-|xoxp-)/.test(v)) return true;
  return false;
}

function throwIfSensitive(entry: GitLogEntry): void {
  // Walk all values in the entry looking for tokens / keys / passphrases.
  for (const [k, v] of Object.entries(entry)) {
    if (isSecretKey(k) && v != null && v !== "") {
      throw new Error(
        `GitLogger: refusing to log sensitive field "${k}". Sensitive credentials must never appear in log entries.`,
      );
    }
    if (typeof v === "string" && isSensitiveValue(v)) {
      throw new Error(
        `GitLogger: refusing to log value that appears to be a token or private key (field "${k}").`,
      );
    }
  }
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

const isAbsent = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function fileSize(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).size;
  } catch (err) {
    if (isAbsent(err)) return 0; // no log yet
    throw err;
  }
}

async function rotateIfNeeded(filePath: string): Promise<void> {
  const size = await fileSize(filePath);
  if (size < MAX_FILE_SIZE) return;

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const archiveName = `git-ops.${ts}.log.gz`;
  const dir = path.dirname(filePath);
  const archivePath = path.join(dir, archiveName);

  // Simple rotation: rename current file, start a new one. Compression would
  // require zlib streaming; the .gz suffix marks it for manual or cron-based
  // compression. A concurrent writer may have rotated it first (absent): the
  // append below starts the new file either way.
  try {
    await fs.rename(filePath, archivePath);
  } catch (err) {
    if (!isAbsent(err)) throw err;
  }
}

async function pruneOldArchives(dir: string): Promise<void> {
  const now = Date.now();
  for (const f of await fs.readdir(dir)) {
    if (!f.startsWith("git-ops.") || !f.endsWith(".log.gz")) continue;
    const fp = path.join(dir, f);
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(fp)).mtimeMs;
    } catch (err) {
      if (isAbsent(err)) continue; // pruned by a concurrent writer
      throw err;
    }
    if (now - mtimeMs > RETENTION_MS) await fs.rm(fp, { force: true });
  }
}

const CONSOLE_LEVELS_SET = new Set(CONSOLE_LEVELS);

export class GitLogger {
  private stream: WriteStream | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  /** Count of log lines that failed to persist to disk — there's no caller
   *  waiting on a log write to surface this to, so it can't throw/reject
   *  anywhere meaningful; exposed instead so a persistently-broken log sink
   *  is at least visible somewhere inspectable rather than silently dropping
   *  every line forever. */
  private droppedWrites = 0;

  getDroppedWriteCount(): number {
    return this.droppedWrites;
  }

  private get consoleLevel(): GitLogLevel {
    const env = (process.env.GITOPS_LOG_LEVEL || "warn").toLowerCase() as GitLogLevel;
    return LEVEL_ORDER.includes(env) ? env : "warn";
  }

  private shouldLogToConsole(level: GitLogLevel): boolean {
    return levelRank(level) >= levelRank(this.consoleLevel);
  }

  private async writeRecord(record: FullLogRecord): Promise<void> {
    // Per write, not once per process: the data dir is not a constant (a
    // preview's clone, a test's sandbox), and a directory made once for the
    // first one left every later write failing with ENOENT.
    await ensureDir(gitLogsDir());

    // Every secret BOS holds, by value, under any key — the same values the
    // central log's sinks replace (004 FR-005a). When they cannot be had, the
    // line is not written: a dropped write, counted and reported below.
    const line = JSON.stringify(await redactHeldSecrets(record)) + "\n";
    const filePath = gitLogFile();

    await rotateIfNeeded(filePath);

    await new Promise<void>((resolve, reject) => {
      const s = createWriteStream(filePath, { flags: "a" });
      // The stream's own "error" event (e.g. the log directory vanished
      // between init() and here — a real race under test harnesses that
      // remove their sandboxed dataDir) is SEPARATE from write()'s callback
      // error and fires asynchronously; without this listener it's an
      // unhandled EventEmitter error, which Node surfaces as an uncaught
      // exception that this function's own try/catch can never see — not a
      // promise rejection the caller's .catch() on writeQueue can absorb.
      let settled = false;
      s.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      s.write(line, (err) => {
        s.end(() => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        });
      });
    });

    // Prune old archives periodically (every ~100 writes). The record is
    // written by now: a failed prune is reported, never counted as a lost line.
    if (Math.random() < 0.01) {
      await pruneOldArchives(gitLogsDir()).catch((err) => logger().error("gitops", "could not prune old git-ops.log archives", err));
    }
  }

  private emit(level: GitLogLevel, entry: GitLogEntry): void {
    // Validate: never log sensitive data.
    throwIfSensitive(entry);

    // Redacted before it is written — the FILE record too, not only the copy
    // forwarded below: by the one log redaction (004 FR-005), so a URL's
    // userinfo (`https://<token>@host`) or a secret-named value never
    // reaches git-ops.log.
    const record: FullLogRecord = redactSecrets({
      ts: new Date().toISOString(),
      level,
      op: entry.op,
      ...(entry.repoPath !== undefined ? { repoPath: entry.repoPath } : {}),
      ...(entry.remote !== undefined ? { remote: entry.remote } : {}),
      ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
      ...(entry.user !== undefined ? { user: entry.user } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.success !== undefined ? { success: entry.success } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    });

    // Fire-and-forget file write — intentional (callers must never block on
    // logging) — but a persistent failure is now counted, not just dropped.
    this.writeQueue = this.writeQueue.then(() => this.writeRecord(record)).catch((err) => {
      this.droppedWrites += 1;
      logger().error("gitops", `a git-ops.log line could not be written (${this.droppedWrites} so far)`, err, { op: record.op });
    });
    // Don't block caller.
    void this.writeQueue;

    // Forward warn+ to central BOS logger.
    if (this.shouldLogToConsole(level)) {
      const centralLevel = level === "critical" ? "error" : level;
      const data = redactSecrets({
        op: entry.op,
        repoPath: entry.repoPath,
        remote: entry.remote,
        provider: entry.provider,
        user: entry.user,
        durationMs: entry.durationMs,
        success: entry.success,
        error: entry.error,
      });
      logger()[centralLevel]("gitops", entry.error?.message ?? entry.op, data);
    }
  }

  debug(entry: GitLogEntry): void {
    this.emit("debug", entry);
  }

  info(entry: GitLogEntry): void {
    this.emit("info", entry);
  }

  warn(entry: GitLogEntry): void {
    this.emit("warn", entry);
  }

  error(entry: GitLogEntry): void {
    this.emit("error", entry);
  }

  critical(entry: GitLogEntry): void {
    this.emit("critical", entry);
  }

  /** Flush any buffered writes (for graceful shutdown). */
  async flush(): Promise<void> {
    await this.writeQueue;
  }
}

// Singleton for the gitops layer.
let _instance: GitLogger | undefined;

export function gitLogger(): GitLogger {
  return (_instance ??= new GitLogger());
}

// Export helpers for testing.
export { throwIfSensitive as _throwIfSensitive, CONSOLE_LEVELS_SET as _CONSOLE_LEVELS_SET, LEVEL_ORDER as _LEVEL_ORDER };
