import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { dueJob, resetSchedulerState, useTestDataDir, writeJobStore } from "./_test-env";
import { getJob, invalidateCache, listHistory, registerHandler, runJobNow } from "../../src/lib/scheduler/engine";
import { _unregisterInternalRefForTests, registerInternalRef } from "../../src/lib/agent/memory/internal-handler";

// registerHandler answers the restore of what it replaced.
//
//   npm run test:unit -- tests/scheduler/handler-restore.test.ts
//
// The engine keeps one handler per kind for the whole process, and
// internal-handler.ts installs its `internal` dispatcher once per module. A
// test that swapped in a stub and left it there sent every later file's
// internal jobs in that worker to the stub — tests/self-heal/diagnostician's
// handler tests read `{ status: "success" }` with no output, only in full
// runs. The guard tests/specs/test-scheduler-handlers-restored.test.ts makes
// every test keep the restore.

const REF = "test.handler-restore";

test("a replaced handler comes back when the replacement is restored", async () => {
  resetSchedulerState();
  invalidateCache();
  const { dir, cleanup } = useTestDataDir("scheduler-handler-restore");
  try {
    registerInternalRef(REF, async () => ({ status: "success", output: "the real dispatcher" }));
    writeJobStore(dir, [dueJob("handler-restore-job", { handler: { kind: "internal", ref: REF } })]);
    const job = await getJob("handler-restore-job");
    if (!job) throw new Error("the job was not written");

    const restore = registerHandler("internal", async () => ({ status: "success", output: "a stub" }));
    await runJobNow(job);
    expect((await listHistory(job.id)).at(-1)?.output).toBe("a stub");

    restore();
    await runJobNow(job);
    expect((await listHistory(job.id)).at(-1)?.output).toBe("the real dispatcher");
  } finally {
    _unregisterInternalRefForTests(REF);
    await cleanup();
  }
});
