import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { LogSink } from "@/lib/logging/interface/log-sink";
import type { LogRecord } from "@/lib/logging/models/log-models";
import { logsDir, safeName, dayFileName, recordLine } from "@/lib/logging/paths";
// The Supervisor's store redacts with this same function: one rule (FR-005).
import { redactSecrets } from "../../../../tools/supervisor/redact.cjs";

// Dev fallback used only when no Supervisor is present. Writes the same timeline +
// per-session layout locally so the Logs viewer still works. Appends are serialized
// through one queue (single process) so lines never interleave — the service's
// flushes and /api/logs' browser batches both ship here.
export class FileLogSink implements LogSink {
  /** Settles when the last write has: the next one waits for it, whatever its
   *  outcome — a failed write's error goes to ITS caller, not to the next. */
  private queue: Promise<void> = Promise.resolve();

  ship(records: LogRecord[]): Promise<void> {
    if (records.length === 0) return Promise.resolve();
    const write = this.queue.then(() => this.write(records));
    this.queue = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  private async write(records: LogRecord[]): Promise<void> {
    const dir = logsDir();
    const sessionsDir = path.join(dir, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
    for (const rec of records) {
      const ts = typeof rec.ts === "number" ? rec.ts : Date.now();
      // Redacted before it is stored, never after (004 FR-005).
      const line = recordLine(redactSecrets({ ...rec, ts, rxts: Date.now() }));
      await fs.appendFile(path.join(dir, dayFileName(ts)), line);
      if (rec.sessionId) {
        await fs.appendFile(path.join(sessionsDir, safeName(rec.sessionId) + ".jsonl"), line);
      }
    }
  }
}
