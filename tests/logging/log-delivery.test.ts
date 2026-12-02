// A log line is written before a flush says it is, and a line that could not be
// written is reported — never silently lost (found by 057 row 15, beside a test
// that read its own log too early: tests/assistant/start-run-truthful.test.ts).
//
//   npm run test:unit -- tests/logging/log-delivery.test.ts
//
// Four defects on one path:
//  - LoggingService.flush() returned at once when the buffer was empty — also
//    while a timer-started flush was still WRITING the records it had taken. A
//    caller that flushed and then read the log raced the write.
//  - FileLogSink.ship ended in `.catch(() => {})`: a write that failed (disk
//    full, permission) resolved, so the service never re-buffered it and the
//    lines were gone.
//  - HttpLogSink never looked at the answer: a Supervisor that refused a batch
//    (5xx while it restarts, 4xx for a bad one) counted as delivered.
//  - LoggingService re-buffered EVERY failure, so one batch the Supervisor
//    refuses for what it is would be re-sent with every later flush, forever.
// And POST /api/logs answered `{ok:true}` whatever happened to the records.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { LoggingService } from "../../src/lib/logging/services/logging-service";
import { FileLogSink } from "../../src/lib/logging/sinks/file-log-sink";
import { HttpLogSink } from "../../src/lib/logging/sinks/http-log-sink";
import { RedactingLogSink } from "../../src/lib/logging/sinks/redacting-log-sink";
import { LogRefusedError, type LogSink } from "../../src/lib/logging/interface/log-sink";
import type { LogRecord } from "../../src/lib/logging/models/log-models";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("log-delivery");
});
test.afterEach(() => env.cleanup());

/** console.error, captured for the duration of `fn`. */
async function stderr<T>(fn: () => Promise<T>): Promise<{ result: T; lines: unknown[][] }> {
  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args);
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

/** A sink whose ships are answered by the test. */
function controlledSink() {
  const shipped: LogRecord[][] = [];
  const pending: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  const sink: LogSink = {
    ship: (records) =>
      new Promise<void>((resolve, reject) => {
        shipped.push(records);
        pending.push({ resolve, reject });
      }),
  };
  const answer = async (how: "ok" | unknown) => {
    while (!pending.length) await new Promise((r) => setImmediate(r));
    const p = pending.shift()!;
    if (how === "ok") p.resolve();
    else p.reject(how);
  };
  return { sink, shipped, answer };
}

const line = (msg: string) => ({ level: "info" as const, component: "test", msg });

test("a flush resolves once the write already in flight has landed", async () => {
  const { sink, answer } = controlledSink();
  const svc = new LoggingService(() => sink);
  svc.log(line("one"));
  void svc.flush(); // a timer's flush: it took the record and is writing it

  let landed = false;
  const mine = svc.flush().then(() => (landed = true));
  await new Promise((r) => setImmediate(r));
  expect(landed).toBe(false);

  await answer("ok");
  await mine;
  expect(landed).toBe(true);
});

test("a write that failed is reported with its cause, kept, and shipped by the next flush", async () => {
  const { sink, shipped, answer } = controlledSink();
  const svc = new LoggingService(() => sink);
  svc.log(line("kept"));
  const { lines } = await stderr(async () => {
    const f = svc.flush();
    await answer(new Error("ECONNREFUSED"));
    await f;
  });
  expect(JSON.stringify(lines.map((l) => l.map(String)))).toContain("ECONNREFUSED");

  const again = svc.flush();
  await answer("ok");
  await again;
  expect(shipped.map((b) => b.map((r) => r.msg))).toEqual([["kept"], ["kept"]]);
});

// Under the Supervisor, BOS starts before the Supervisor's log store listens:
// every flush of its first seconds fails. Each failure is the same fact, so it
// is said once — when the outage begins — and once more when it ends, not at
// every 1.5 s flush with a stack trace.
test("an outage is reported when it begins and when it ends, not at every flush", async () => {
  const { sink, answer } = controlledSink();
  const svc = new LoggingService(() => sink);
  const { lines } = await stderr(async () => {
    for (let i = 0; i < 3; i++) {
      svc.log(line(`during ${i}`));
      const f = svc.flush();
      await answer(new Error("ECONNREFUSED"));
      await f;
    }
    const ok = svc.flush();
    await answer("ok");
    await ok;
  });
  const said = lines.map((l) => l.map(String).join(" "));
  expect(said).toHaveLength(2);
  expect(said[0]).toMatch(/ECONNREFUSED/);
  expect(said[1]).toMatch(/answers again.*3 log record.*kept/);
});

test("a batch the sink refuses for what it is is dropped and reported, not re-sent with every flush", async () => {
  const { sink, shipped, answer } = controlledSink();
  const svc = new LoggingService(() => sink);
  svc.log(line("refused"));
  const { lines } = await stderr(async () => {
    const f = svc.flush();
    await answer(new LogRefusedError("HTTP 400: bad record"));
    await f;
  });
  expect(JSON.stringify(lines.map((l) => l.map(String)))).toContain("HTTP 400: bad record");

  svc.log(line("next"));
  const next = svc.flush();
  await answer("ok");
  await next;
  expect(shipped.map((b) => b.map((r) => r.msg))).toEqual([["refused"], ["next"]]);
});

test("the file sink rejects a write it could not make, and its next write still lands", async () => {
  const sink = new FileLogSink();
  const logs = join(env.dir, "logs");
  writeFileSync(logs, "a file where the directory should be");
  const rec = { ts: Date.now(), level: "info", stream: "backend", component: "test", msg: "blocked" } as LogRecord;
  await expect(sink.ship([rec])).rejects.toThrow(/EEXIST|ENOTDIR/);

  rmSync(logs);
  mkdirSync(logs);
  await sink.ship([{ ...rec, msg: "landed" }]);
  const text = readdirSync(logs)
    .filter((f) => f.startsWith("timeline-"))
    .map((f) => readFileSync(join(logs, f), "utf8"))
    .join("");
  expect(text).toContain("landed");
});

test.describe("the Supervisor sink", () => {
  let server: Server;
  let status = 200;
  test.beforeEach(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status === 200 ? { ok: true } : { error: `refused with ${status}` }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  test.afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rec = { ts: 1, level: "info", stream: "backend", component: "t", msg: "m" } as LogRecord;

  test("delivered is a 2xx; a 5xx is a failure to retry; a 4xx is a refusal", async () => {
    status = 200;
    await new HttpLogSink(base()).ship([rec]);

    status = 503;
    const transient = await new HttpLogSink(base()).ship([rec]).then(() => undefined, (e: unknown) => e);
    expect(String(transient)).toContain("503");
    expect((transient as { refused?: boolean }).refused).not.toBe(true);

    status = 400;
    const refused = await new HttpLogSink(base()).ship([rec]).then(() => undefined, (e: unknown) => e);
    expect(String(refused)).toContain("refused with 400");
    expect((refused as { refused?: boolean }).refused).toBe(true);
  });
});

test("POST /api/logs answers with what happened to the records", async () => {
  const { POST } = await import("../../src/app/api/logs/route");
  const post = (body: string) => POST(new Request("http://bos.test/api/logs", { method: "POST", body, headers: { "content-type": "application/json" } }));

  expect((await post("{not json")).status).toBe(400);

  const ok = await post(JSON.stringify({ records: [{ level: "info", component: "ui", msg: "hello" }] }));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true, n: 1 });

  rmSync(join(env.dir, "logs"), { recursive: true, force: true });
  writeFileSync(join(env.dir, "logs"), "a file where the directory should be");
  const failed = await post(JSON.stringify({ records: [{ level: "info", component: "ui", msg: "lost?" }] }));
  expect(failed.status).toBe(502);
  expect(((await failed.json()) as { error: string }).error).toMatch(/EEXIST|ENOTDIR/);
});

// The sink was chosen ONCE per process, from BOS_SUPERVISOR_URL at the logger's
// first use. A test that stood up a stub Supervisor while the logger was first
// used left every later record in that worker shipping to a closed port
// (ECONNREFUSED, reported now that the HTTP sink no longer swallows). The same
// shape as a data path bound at module load: the choice follows the variable.
test("the sink follows BOS_SUPERVISOR_URL, and each flush ships through the current one", async () => {
  const { logSink } = await import("../../src/lib/logging/server-logger");
  const previous = process.env.BOS_SUPERVISOR_URL;
  try {
    // Either one behind the redaction of declared secrets (004 FR-005a).
    const picked = () => (logSink() as RedactingLogSink).inner;
    process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:9";
    expect(logSink()).toBeInstanceOf(RedactingLogSink);
    expect(picked()).toBeInstanceOf(HttpLogSink);
    delete process.env.BOS_SUPERVISOR_URL;
    expect(picked()).toBeInstanceOf(FileLogSink);
    expect(logSink()).toBe(logSink());
  } finally {
    if (previous === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = previous;
  }

  const a = controlledSink();
  const b = controlledSink();
  let current = a.sink;
  const svc = new LoggingService(() => current);
  svc.log(line("to a"));
  const first = svc.flush();
  await a.answer("ok");
  await first;
  current = b.sink;
  svc.log(line("to b"));
  const second = svc.flush();
  await b.answer("ok");
  await second;
  expect([a.shipped.flat().map((r) => r.msg), b.shipped.flat().map((r) => r.msg)]).toEqual([["to a"], ["to b"]]);
});
