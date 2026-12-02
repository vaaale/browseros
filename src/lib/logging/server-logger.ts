import "server-only";
import { LoggingService } from "@/lib/logging/services/logging-service";
import { HttpLogSink } from "@/lib/logging/sinks/http-log-sink";
import { FileLogSink } from "@/lib/logging/sinks/file-log-sink";
import { RedactingLogSink } from "@/lib/logging/sinks/redacting-log-sink";
import type { LogSink } from "@/lib/logging/interface/log-sink";

// Composition root (dependency injection) for backend logging. The sink follows
// the environment: ship to the Supervisor when BOS_SUPERVISOR_URL is set, else
// write the local dev-fallback files. Resolved per call and kept while the
// variable is unchanged — chosen ONCE, it was whatever the variable said at the
// logger's first use, for the rest of the process (a test's stub Supervisor,
// gone a second later).
//
// Either way, through the RedactingLogSink: a declared secret's value is
// replaced before a record leaves BOS (004 FR-005a).
let _sink: { url: string; sink: LogSink } | null = null;
export function logSink(): LogSink {
  const url = (process.env.BOS_SUPERVISOR_URL || "").trim();
  if (_sink?.url !== url) {
    _sink = { url, sink: new RedactingLogSink(url ? new HttpLogSink(url) : new FileLogSink(), declaredSecretValues) };
  }
  return _sink.sink;
}

// Imported when first needed, not at load: the config registry reaches most of
// BOS, and much of BOS imports this logger.
async function declaredSecretValues(): Promise<readonly string[]> {
  return (await import("@/lib/config/secret-values")).currentSecretValues();
}

let _logger: LoggingService | null = null;
export function logger(): LoggingService {
  return (_logger ??= new LoggingService(logSink));
}
