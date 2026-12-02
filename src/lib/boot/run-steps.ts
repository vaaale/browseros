// Ordered server-startup steps with per-step containment.
//
// Startup used to be one try around everything: a throw from any step without
// its own catch silently skipped every step after it (no services, no
// scheduler, no event kernel) with a single console line as the only trace.
// Here each step is contained — its failure is logged with the cause and
// reported — and only the steps that NEED it (`after`) are skipped, with the
// reason; every independent later step still runs.
//
// Containing a step's failure is a deliberate decision at a system boundary:
// a server that half-starts with every failure in its log is recoverable,
// one that stops at the first bad file is not.

export interface BootStep {
  /** Unique, stable name — what `after` refers to and what the log shows. */
  name: string;
  /** Steps that must have SUCCEEDED for this one to run. */
  after?: string[];
  run: () => Promise<void> | void;
}

export interface BootReport {
  failed: { name: string; error: string }[];
  skipped: { name: string; because: string[] }[];
}

export interface BootLog {
  error: (msg: string, error?: string) => void;
}

export async function runBootSteps(steps: BootStep[], log: BootLog): Promise<BootReport> {
  // A dependency on a name that is not an EARLIER step is a wiring bug in the
  // step list itself — refuse to start rather than skip things mysteriously.
  const seen = new Set<string>();
  for (const step of steps) {
    for (const dep of step.after ?? []) {
      if (!seen.has(dep)) throw new Error(`boot step "${step.name}" depends on "${dep}", which is not an earlier step`);
    }
    seen.add(step.name);
  }

  const report: BootReport = { failed: [], skipped: [] };
  const notDone = new Set<string>();
  for (const step of steps) {
    const missing = (step.after ?? []).filter((dep) => notDone.has(dep));
    if (missing.length) {
      notDone.add(step.name);
      report.skipped.push({ name: step.name, because: missing });
      log.error(`boot step ${step.name} skipped: it needs ${missing.join(", ")}, which did not start`);
      continue;
    }
    try {
      await step.run();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      notDone.add(step.name);
      report.failed.push({ name: step.name, error });
      log.error(`boot step ${step.name} failed`, error);
    }
  }
  return report;
}
