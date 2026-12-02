// The scheduler daemon's first tick finds every boot-registered job handler
// registered.
//
//   npm run test:unit -- tests/boot/scheduler-ticks-after-registration.test.ts
//
// Reported on the first start after a redeploy:
//
//   job failed: Self-Heal: Diagnostician
//   No internal handler registered for ref "self-heal.diagnostician"
//
// (or, before anything installed the shared `internal` dispatcher, `No handler
// registered for kind "internal"` — which also auto-pauses the job.)
//
// The job survives a redeploy in the job store, and by the time the new server
// boots it is overdue. The `scheduler` boot step started the daemon, which
// ticks the moment it wins the election (engine.ts beginTicking: `void
// tick()`) — and the Diagnostician's ref was registered by
// `self-heal-diagnostician-job`, seven steps LATER. Any of those steps taking
// longer than one election + tick (the event kernel, conflict recovery…) let
// the daemon dispatch the job into an empty slot.
//
// Driven through the REAL step list in its real order. Each step that comes
// after `scheduler` first waits for the daemon's first tick: the worst case of
// "a later step is slow", made deterministic.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps, type BootStep } from "../../src/lib/boot/run-steps";
import { listHistory, stopDaemon } from "../../src/lib/scheduler/engine";
import { stopEventKernel } from "../../src/lib/events/kernel";
import { _resetSpineRegistrationForTests } from "../../src/lib/self-heal/spine-handler";
import { _unregisterInternalRefForTests } from "../../src/lib/agent/memory/internal-handler";
import {
  SELF_HEAL_SCHEDULER_JOB_ID,
  SELF_HEAL_SCHEDULER_OWNER,
  SELF_HEAL_SCHEDULER_REF,
} from "../../src/lib/self-heal/diagnostician";
import { dueJob, resetSchedulerState, useTestDataDir, writeJobStore } from "../scheduler/_test-env";

const STEPS = ["scheduler", "event-kernel", "self-heal-spine", "self-heal-diagnostician-job"];

test("an overdue Diagnostician job, on the first boot after a redeploy, finds its handler", async () => {
  test.setTimeout(60_000);
  const { dir, cleanup } = useTestDataDir("scheduler-ticks-after-registration");
  resetSchedulerState();
  _unregisterInternalRefForTests(SELF_HEAL_SCHEDULER_REF); // the table is process-wide
  try {
    writeJobStore(dir, [
      dueJob(SELF_HEAL_SCHEDULER_JOB_ID, {
        name: "Self-Heal: Diagnostician",
        category: "system",
        owner: SELF_HEAL_SCHEDULER_OWNER,
        handler: { kind: "internal", ref: SELF_HEAL_SCHEDULER_REF },
      }),
    ]);
    const firstRun = async () => (await listHistory(SELF_HEAL_SCHEDULER_JOB_ID))[0];

    const real = bootSteps().filter((s) => STEPS.includes(s.name));
    const schedulerAt = real.findIndex((s) => s.name === "scheduler");
    const steps: BootStep[] = real.map((step, i) =>
      i <= schedulerAt
        ? step
        : {
            ...step,
            run: async () => {
              await expect.poll(firstRun, { timeout: 15_000, message: "the daemon's first tick" }).toBeTruthy();
              await step.run();
            },
          },
    );
    const report = await runBootSteps(steps, { error: () => undefined });
    expect(report).toEqual({ failed: [], skipped: [] });

    await expect.poll(firstRun, { timeout: 15_000 }).toBeTruthy();
    const first = await firstRun();
    // Either missing-handler form: with no `internal` dispatcher installed yet
    // (the memory plugin off, or not yet activated) the engine also PAUSES the
    // job — one unlucky boot and the Diagnostician never runs again.
    expect(first.error ?? "", "the first run found its handler").not.toMatch(/No (internal )?handler registered/);
  } finally {
    stopDaemon();
    await stopEventKernel();
    _resetSpineRegistrationForTests();
    _unregisterInternalRefForTests(SELF_HEAL_SCHEDULER_REF);
    resetSchedulerState();
    await cleanup();
  }
});
