// A test that replaces one of the scheduler's job handlers must put it back.
//
//   npm run test:unit -- tests/specs/test-scheduler-handlers-restored.test.ts
//
// The engine keeps one handler per kind for the whole process, and Playwright
// reuses a worker across files. tests/scheduler/single-process.test.ts once
// installed a stub `internal` handler — `async () => ({ status: "success" })` —
// and left it there. internal-handler.ts installs its dispatcher only once per
// module, so every later file in that worker ran its internal jobs through the
// stub: tests/self-heal/diagnostician.test.ts's handler tests read a "success"
// with no output (and a "success" where the pass had failed), in 2 of 4 full
// runs and never alone. registerHandler answers the restore; a test binds it.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "..");
// A child process's registrations end with the process.
const SELF = new Set([join("scheduler", "_child-worker.ts"), join("specs", "test-scheduler-handlers-restored.test.ts")]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === ".tmp" || n === "node_modules" ? [] : files(p);
    return /\.(ts|mjs|cjs)$/.test(n) ? [p] : [];
  });
}

test("every test that registers a scheduler job handler keeps the restore it is given", () => {
  const offenders = files(ROOT)
    .filter((f) => !SELF.has(relative(ROOT, f)))
    .flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(ROOT, f)}:${i + 1}` }))
        .filter(({ line }) => /\bregisterHandler\(/.test(line) && !/=\s*(\w+\.)?registerHandler\(/.test(line))
        .map(({ at }) => at),
    )
    .sort();
  expect(offenders).toEqual([]);
});
