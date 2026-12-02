// An internal job registered from either of the server's module instances
// runs, whichever instance the scheduler daemon dispatches from.
//
//   npm run test:unit -- tests/scheduler/internal-refs-across-instances.test.ts
//
// Found on the e2e rig while triaging 058: the scheduler logged, every minute,
//
//   job failed: Memory: Fast Loop — No internal handler registered for ref "memory.fast-loop"
//
// and "internal handler installed" twice, 33 s apart. Next compiles
// instrumentation and the route handlers as separate module instances.
// Instrumentation registers the Diagnostician's ref at boot, and its
// dispatcher is the one the daemon runs; the memory plugin is activated from a
// route, registers the memory loops in the OTHER instance's ref table, and the
// daemon never sees them. The memory loops did not run at all.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import * as boot from "../../src/lib/agent/memory/internal-handler";
import { ensureSystemJob, listHistory, runJobNow } from "../../src/lib/scheduler/engine";

type Registrar = typeof import("../../src/lib/agent/memory/internal-handler");

test("refs registered through two module instances are both dispatched", async () => {
  const { cleanup } = useTestDataDir("internal-refs-across-instances");
  const route = freshModule<Registrar>(require.resolve("../../src/lib/agent/memory/internal-handler"));
  try {
    boot.registerInternalRef("test-058.boot", async () => ({ status: "success", output: "boot" }));
    route.registerInternalRef("test-058.route", async () => ({ status: "success", output: "route" }));

    for (const ref of ["test-058.boot", "test-058.route"]) {
      const job = await ensureSystemJob({
        id: `system:${ref}`,
        name: ref,
        owner: "test",
        handler: { kind: "internal", ref },
        scheduleConfig: { type: "recurring", interval: 60, unit: "minute" },
      });
      await runJobNow(job);
      const [last] = (await listHistory(job.id)).slice(-1);
      expect(last, ref).toMatchObject({ status: "success", output: ref.replace("test-058.", "") });
    }
  } finally {
    boot._unregisterInternalRefForTests("test-058.boot");
    route._unregisterInternalRefForTests("test-058.route");
    await cleanup();
  }
});
