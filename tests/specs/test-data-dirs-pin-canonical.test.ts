// A test that pins BOS_DATA_DIR must pin BOS_CANONICAL_DATA too.
//
//   npm run test:unit -- tests/specs/test-data-dirs-pin-canonical.test.ts
//
// The unit guard (tests/_no-live-deployment.cjs) gives each WORKER one scratch
// root for both. A file that then repoints BOS_DATA_DIR alone leaves canonical
// data — conversations, run leases, anything written through
// canonicalDataDir() — in that worker-wide scratch, shared with every test that
// ran in the worker before it. Found by 062: two parallel workers' fixtures met
// in one "c-test" run lease, and the failure appeared in a test that had done
// nothing wrong. tests/services/_test-env.ts's useTestDataDir pins both; a
// file that sets the env itself must do the same (or say why it may not).

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "..");
const SELF = new Set(["_no-live-deployment.cjs", "_pin-data-dir.ts", join("services", "_test-env.ts")]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === ".tmp" || n === "node_modules" ? [] : files(p);
    return /\.(ts|mjs|cjs)$/.test(n) ? [p] : [];
  });
}

test("every test file that sets BOS_DATA_DIR also pins BOS_CANONICAL_DATA", () => {
  const offenders = files(ROOT)
    .filter((f) => !SELF.has(relative(ROOT, f)))
    .filter((f) => {
      const src = readFileSync(f, "utf8");
      // useTestDataDir and pinDataDir pin canonical data with it; a file on one
      // of them may still move BOS_DATA_DIR alone on purpose (a preview clone
      // over pinned canonical data).
      return /process\.env\.BOS_DATA_DIR\s*=(?!=)/.test(src) && !/BOS_CANONICAL_DATA|useTestDataDir|pinDataDir/.test(src);
    })
    .map((f) => relative(ROOT, f))
    .sort();
  expect(offenders).toEqual([]);
});
