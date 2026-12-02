import "server-only";
import type { LogRecord } from "@/lib/logging/models/log-models";

// A LogSink ships backend/ingested records to the central store. Under the
// Supervisor that is an HTTP hop to the always-on kernel; in no-Supervisor dev it
// is a local file.
//
// `ship` resolves once the records are stored, and REJECTS when they were not —
// with a LogRefusedError when the store refused the batch for what it is
// (asking again gets the same answer), with any other error when it may work
// next time. The LoggingService is the one that never throws into its callers:
// it keeps what may still be shipped and reports the rest. A sink that resolved
// quietly on failure (the old contract) lost the lines without anyone knowing.
export interface LogSink {
  ship(records: LogRecord[]): Promise<void>;
}

/** The store refused this batch; re-sending it would be refused again. */
export class LogRefusedError extends Error {
  /** Checked as a field, not with instanceof: Next compiles the logger into
   *  more than one module graph, each with its own copy of this class. */
  readonly refused = true;
}

export function isLogRefused(err: unknown): boolean {
  return (err as { refused?: unknown } | null)?.refused === true;
}
