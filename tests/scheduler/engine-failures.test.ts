// The job engine's failures are reported, not swallowed.
//
//   npm run test:unit -- tests/scheduler/engine-failures.test.ts
//
// Found beside the boot-order defect (tests/boot/scheduler-ticks-after-
// registration.test.ts), on the very path it took — a job dispatched with no
// handler is auto-paused:
//
//   await pauseJob(job.id).catch(() => {});
//
// so a pause that failed left the job re-failing every tick with nothing in
// the log saying why it was never paused. The run is now recorded and paused in
// ONE store write — there is no second write left to fail on its own, and a
// failed one propagates to runOne, which logs it with its cause. Two more
// swallows in the same file:
//
//   await vfs.remove(historyPath(jobId)).catch(() => {});   // deleteJob
//   } catch { /* Tolerate one bad line */ }                  // listHistory
//
// deleteJob removed the job and kept its history whenever the history could
// not be removed — a job re-created with that id inherits it — and
// listHistory's docstring promised a warning for a bad line it never logged.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { captureLogs } from "../_capture-logs";
import { _withoutHandlerForTests, deleteJob, invalidateCache, listHistory, listJobs, runJobNow } from "../../src/lib/scheduler/engine";
import { dueJob, resetSchedulerState, useTestDataDir, writeJobStore } from "./_test-env";

let env: ReturnType<typeof useTestDataDir>;
const historyDir = () => path.join(env.dir, "vfs", "Documents", "System", "scheduler-history");

test.beforeEach(() => {
  env = useTestDataDir("scheduler-engine-failures");
  resetSchedulerState();
  invalidateCache();
});
test.afterEach(async () => {
  for (const dir of [path.join(historyDir(), "t-del.jsonl"), historyDir(), path.dirname(historyDir())]) {
    try {
      chmodSync(dir, 0o755);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  invalidateCache();
  resetSchedulerState();
  await env.cleanup();
});

test("a job whose history cannot be removed is not deleted, and the delete says why", async () => {
  writeJobStore(env.dir, [dueJob("t-del", { status: "paused" })]);
  mkdirSync(path.join(historyDir(), "t-del.jsonl"), { recursive: true }); // a history that is a non-empty dir…
  writeFileSync(path.join(historyDir(), "t-del.jsonl", "x"), "x");
  chmodSync(path.join(historyDir(), "t-del.jsonl"), 0o555); // …whose entries cannot be removed

  await expect(deleteJob("t-del")).rejects.toThrow(/EACCES|permission/i);
  expect((await listJobs()).map((j) => j.id)).toContain("t-del");
});

test("a history line that is not JSON is skipped, with a warning naming the job", async () => {
  mkdirSync(historyDir(), { recursive: true });
  const ok = { id: "e1", jobId: "t-hist", executedAt: new Date().toISOString(), status: "success", duration: 1 };
  writeFileSync(path.join(historyDir(), "t-hist.jsonl"), `${JSON.stringify(ok)}\n{"partial\n`);

  const { result, records } = await captureLogs(() => listHistory("t-hist"));
  expect(result).toEqual([ok]);
  expect(records.find((r) => r.level === "warn" && JSON.stringify(r).includes("t-hist"))).toBeTruthy();
});

test("a job dispatched with no handler is recorded as failed and paused, in one write", async () => {
  // "No handler" is SET, not assumed: the engine's handlers are process-wide,
  // and a file that ran earlier in this worker (one booting the scheduler, as
  // tests/boot/scheduler-ticks-after-registration does) leaves the internal
  // dispatcher installed — the job then failed on its ref and stayed active.
  const restore = _withoutHandlerForTests("internal");
  try {
    writeJobStore(env.dir, [dueJob("t-pause", { handler: { kind: "internal", ref: "x" } })]);
    const [job] = await listJobs();
    await runJobNow(job);
    invalidateCache();
    const [after] = await listJobs();
    expect(after).toMatchObject({ id: "t-pause", status: "paused" });
    expect(await listHistory("t-pause")).toEqual([expect.objectContaining({ status: "error", error: 'No handler registered for kind "internal"' })]);
  } finally {
    restore();
  }
});
