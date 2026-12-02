import "server-only";
import type { LogSink } from "@/lib/logging/interface/log-sink";
import type { LogRecord } from "@/lib/logging/models/log-models";
// The one log redaction (004 FR-005, FR-005a).
import { redactSecrets } from "../../../../tools/supervisor/redact.cjs";

// Every record BOS logs leaves its process through this sink — the logger's
// batches and the browser's posted to /api/logs (server-logger.ts's `logSink`
// wraps whichever sink the environment picks). It applies the one redaction
// WITH the current values of the declared secret settings, which only BOS can
// know: shipped to the Supervisor, a record already has them replaced.
//
// When the values cannot be had at all, the batch is not shipped — it rejects
// as a ship that may work next time, which the LoggingService keeps and
// reports — rather than shipped with a secret left in it.
export class RedactingLogSink implements LogSink {
  constructor(
    /** The sink the environment picked (server-logger.ts). */
    readonly inner: LogSink,
    private readonly secretValues: () => Promise<readonly string[]>,
  ) {}

  async ship(records: LogRecord[]): Promise<void> {
    if (records.length === 0) return;
    const values = await this.secretValues();
    await this.inner.ship(redactSecrets(records, values));
  }
}
