// The unit run's global teardown (playwright.unit.config.ts): fails the run on
// any non-streamed model request the streaming guard recorded
// (tests/_streamed-model-calls.cjs; spec 056 FR-007), and on anything a test
// left in the scratch dirs (tests/_test-scratch.ts). A throwing global
// teardown fails a Playwright run, so a violation fails the suite even when the
// test that made it — or the product code it drove — caught the guard's 400.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { leftovers, TESTS_DIR } from "./_test-scratch";

export default async function globalTeardown(): Promise<void> {
  await checkRun({
    scratchRoot: TESTS_DIR,
    modelCallLog: process.env.BOS_TEST_MODEL_CALL_LOG,
    // This process's own data dir from tests/_no-live-deployment.cjs — in use
    // until it exits, and removed then.
    live: [join("services", ".tmp", `worker-${process.pid}`)],
  });
}

/** Both checks, always: one violation must not hide the other. Its inputs are
 *  parameters so a test can run it against its own directory — the real
 *  scratch dirs are full of other tests' live fixtures while the suite runs. */
export async function checkRun(opts: { scratchRoot: string; modelCallLog?: string; live?: string[] }): Promise<void> {
  const problems = [scratchLeftovers(opts.scratchRoot, opts.live ?? []), modelCalls(opts.modelCallLog)].filter((p): p is string => p !== null);
  if (problems.length) throw new Error(problems.join("\n\n"));
}

function scratchLeftovers(root: string, live: string[]): string | null {
  const left = leftovers(root).filter((l) => !live.includes(l));
  if (!left.length) return null;
  // Grouped by fixture label — the name with its `-<pid>-<counter>` taken out —
  // so a leaking test is named once rather than once per run.
  const byLabel = new Map<string, number>();
  for (const l of left) {
    const label = l.replace(/-\d+-\d+(?=-|$)/, "");
    byLabel.set(label, (byLabel.get(label) ?? 0) + 1);
  }
  return (
    `Tests left ${left.length} entr${left.length === 1 ? "y" : "ies"} in the scratch dirs — every fixture must remove what it made, ` +
    "siblings included (a dangling link left under the checkout fails `next build`; tests/_test-scratch.ts):\n" +
    [...byLabel].map(([label, n]) => `  ${label}  ×${n}`).join("\n")
  );
}

function modelCalls(file: string | undefined): string | null {
  if (!file || !existsSync(file)) return null;
  const recorded = readFileSync(file, "utf8").trim();
  if (!recorded) return null;
  return (
    "Non-streamed model requests were made during this unit run — every model call must stream " +
    "(constitution II; spec 056 FR-007). Send them through src/lib/agent/model-call/ (callModel):\n" +
    recorded
  );
}
