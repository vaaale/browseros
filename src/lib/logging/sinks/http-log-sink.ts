import "server-only";
import { LogRefusedError, type LogSink } from "@/lib/logging/interface/log-sink";
import { responseError } from "@/lib/http/response-error";
import type { LogRecord } from "@/lib/logging/models/log-models";

// Ships records to the always-on Supervisor sink (POST /__supervisor/logs). Used
// whenever BOS runs under the Supervisor (BOS_SUPERVISOR_URL set). A short timeout
// keeps a wedged kernel from blocking the caller; the LoggingService re-buffers a
// failure that may pass next time, so a brief promote/discard swap doesn't lose
// records, and drops (and reports) a batch the Supervisor refused.
export class HttpLogSink implements LogSink {
  private readonly endpoint: string;

  constructor(baseUrl: string) {
    this.endpoint = `${baseUrl.replace(/\/$/, "")}/__supervisor/logs`;
  }

  async ship(records: LogRecord[]): Promise<void> {
    if (records.length === 0) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ records }),
        signal: controller.signal,
      });
      if (res.ok) return;
      // 4xx: the Supervisor refused the batch itself. 5xx: it could not store
      // it now (a restart, a promote) — worth another try.
      const reason = `the Supervisor log store answered HTTP ${res.status}: ${await responseError(res)}`;
      throw res.status >= 400 && res.status < 500 ? new LogRefusedError(reason) : new Error(reason);
    } finally {
      clearTimeout(timer);
    }
  }
}
