import "server-only";
import { isLogRefused, type LogSink } from "@/lib/logging/interface/log-sink";
import { stringifyOrString } from "@/lib/safe-parse";
import type { LogRecord, LogRecordInput } from "@/lib/logging/models/log-models";
import { getLogContext, currentVersionLabel } from "@/lib/logging/context";

// Backend logging entry point that core src/lib functions call. Buffers records and
// ships them to the configured sink in batches. It is FIRE-AND-FORGET: it never
// throws into caller code and never blocks a request. Request-scoped sessionId /
// versionLabel are pulled from AsyncLocalStorage so callers don't thread them.
//
// Its own failures have one channel left — stderr — and go there with their
// cause: a line that could not be recorded, a batch that could not be shipped.
const FLUSH_INTERVAL_MS = 1_500;
const MAX_BUFFER = 500;

export class LoggingService {
  private buffer: LogRecord[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Settles when the latest flush's ship has. Flushes run one after another,
   *  so a flush resolves only once everything logged before it is shipped or
   *  accounted for — including records an earlier flush took and is writing. */
  private shipping: Promise<void> = Promise.resolve();
  /** The log store did not take the last batch: an outage is on, and has been
   *  reported. Each failure during it is the same fact. */
  private outage = false;

  /** `sinkOf` is asked at every ship: where records go follows the
   *  environment (server-logger.ts), never the one current at construction. */
  constructor(private readonly sinkOf: () => LogSink) {}

  log(input: LogRecordInput): void {
    try {
      const ctx = getLogContext();
      const sessionId = input.sessionId ?? ctx.sessionId;
      const rec: LogRecord = {
        ts: input.ts ?? Date.now(),
        level: input.level,
        stream: input.stream ?? "backend",
        component: input.component || "",
        ...(input.conversation ? { conversation: input.conversation } : {}),
        msg: input.msg,
        ...(input.data !== undefined ? { data: input.data } : {}),
        ...(input.err ? { err: input.err } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(sessionId ? { sessionId } : {}),
        versionLabel: input.versionLabel ?? ctx.versionLabel ?? currentVersionLabel(),
      };
      this.buffer.push(rec);
      if (this.buffer.length >= MAX_BUFFER) void this.flush();
      else this.schedule();
    } catch (err) {
      // Logging never throws into its caller (getLogContext, a version label
      // that cannot be read): the line is lost, and stderr says so.
      console.error("logging: a log line could not be recorded", err);
    }
  }

  debug(component: string, msg: string, data?: unknown): void {
    this.log({ level: "debug", component, msg, data });
  }
  info(component: string, msg: string, data?: unknown): void {
    this.log({ level: "info", component, msg, data });
  }
  warn(component: string, msg: string, data?: unknown): void {
    this.log({ level: "warn", component, msg, data });
  }
  error(component: string, msg: string, err?: unknown, data?: unknown): void {
    this.log({ level: "error", component, msg, data, err: toErr(err) });
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), FLUSH_INTERVAL_MS);
    // Don't keep the process alive just to flush logs.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Ship what is buffered, after any ship already in flight. Never rejects. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.buffer;
    this.buffer = [];
    this.shipping = this.shipping.then(() => this.ship(batch));
    return this.shipping;
  }

  private async ship(batch: LogRecord[]): Promise<void> {
    if (batch.length === 0) return;
    try {
      await this.sinkOf().ship(batch);
    } catch (err) {
      if (isLogRefused(err)) {
        // Refused for what it is: sending it again gets the same answer, and
        // would hold every line logged after it.
        console.error(`logging: ${batch.length} log record(s) were refused by the log store and dropped`, err);
        return;
      }
      // A store that may answer next time (a promote/discard server swap, a
      // Supervisor still starting): keep a bounded tail for the next flush, so
      // the outage loses as little as possible. Said once, when it begins.
      if (!this.outage) console.error(`logging: the log store did not take ${batch.length} log record(s); they are kept until it answers`, err);
      this.outage = true;
      this.buffer = [...batch, ...this.buffer].slice(-MAX_BUFFER);
      return;
    }
    if (this.outage) {
      this.outage = false;
      console.error(`logging: the log store answers again; ${batch.length} log record(s) shipped, the kept ones included`);
    }
  }
}

function toErr(err: unknown): { message: string; stack?: string } | undefined {
  if (err === undefined || err === null) return undefined;
  if (err instanceof Error) return { message: err.message, ...(err.stack ? { stack: err.stack } : {}) };
  if (typeof err === "object") {
    const o = err as { message?: unknown; stack?: unknown };
    const message = typeof o.message === "string" && o.message ? o.message : stringifyOrString(err);
    const stack = typeof o.stack === "string" ? o.stack : undefined;
    return stack ? { message, stack } : { message };
  }
  return { message: String(err) };
}

