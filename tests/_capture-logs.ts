// Every logger() call made during `fn()`, captured instead of reaching the real
// sink — so a test can assert that a failure was logged, at what level, under
// which component and with which cause.

import { logger } from "../src/lib/logging/server-logger";

export type LogRecord = { level: string; component: string; msg: string; data?: unknown; err?: unknown };

export async function captureLogs<T>(fn: () => Promise<T> | T): Promise<{ result: T; records: LogRecord[] }> {
  const records: LogRecord[] = [];
  const svc = logger();
  const originalLog = svc.log.bind(svc);
  svc.log = (input) => void records.push({ level: input.level, component: input.component, msg: input.msg, data: input.data, err: input.err });
  try {
    return { result: await fn(), records };
  } finally {
    svc.log = originalLog;
  }
}
