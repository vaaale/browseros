// Next.js server-boot hook. Runs once per server process (dev + prod, and once
// per user container under the bastion).
//
// This is the ONLY instrumentation file. Next.js resolves the hook from either
// `<root>/instrumentation.ts` or `<root>/src/instrumentation.ts`, and when both
// exist one silently wins — which has twice disabled everything below (a Jul 22
// rename to `instrumentation.node.ts`, then a Jul 28 root-level duplicate).
// Both times the symptom was identical: no services, no scheduler, no error.
// Keep the hook here, in this file, under this name; the steps it runs are
// src/lib/boot/steps.ts.
export async function register(): Promise<void> {
  // Only the Node.js runtime can run any of this (fs, worker_threads, timers,
  // server-only libs).
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { runBootSteps } = await import("@/lib/boot/run-steps");
  const { logger } = await import("@/lib/logging");

  // Every step is contained by runBootSteps (see src/lib/boot/steps.ts).
  const { bootSteps } = await import("@/lib/boot/steps");
  const report = await runBootSteps(bootSteps(), {
    error: (msg, error) => logger().error("boot", msg, undefined, error ? { error } : undefined),
  });

  if (report.failed.length || report.skipped.length) {
    logger().error("boot", "server started with boot steps that did not complete", undefined, {
      failed: report.failed.map((f) => f.name),
      skipped: report.skipped.map((s) => s.name),
    });
  }
}
