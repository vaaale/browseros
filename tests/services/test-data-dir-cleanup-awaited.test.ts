// useTestDataDir's cleanup is awaited wherever it is called.
//
//   npm run test:unit -- tests/services/test-data-dir-cleanup-awaited.test.ts
//
// It returns a Promise (it removes the directory once the logger has settled).
// Called bare — `cleanup();` in a `finally` — a removal that fails rejects
// after its test has passed, and Playwright reports it against whichever test
// the worker runs next: an ENOTEMPTY from file-tools-server.test.ts surfaced
// as a failure of hook-guard.test.ts (058). 107 files called it that way.
// Tests are not typechecked, so no-floating-promises cannot see this; this
// scan is the check.

import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
const REPO = path.join(ROOT, "..");
// The unit config also runs the suites beside their modules
// (`src/**/__tests__/`, its gitlab projects). They were outside this scan, and
// a bare cleanup in gitlab's pipeline.test.ts left its data dir behind for the
// teardown's scratch check to fail the whole run on.
const SRC = path.join(REPO, "src");

/** Every `__tests__` directory under src/. */
function srcTestDirs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!statSync(full).isDirectory()) continue;
    if (name === "__tests__") out.push(full);
    else out.push(...srcTestDirs(full));
  }
  return out;
}

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === ".tmp" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...testFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("no file that uses useTestDataDir calls its cleanup without awaiting it", () => {
  const bare: string[] = [];
  for (const file of [ROOT, ...srcTestDirs(SRC)].flatMap(testFiles)) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("useTestDataDir(")) continue;
    text.split("\n").forEach((line, i) => {
      // `cleanup();` and `env.cleanup();` alike — the second form was missed
      // by the first sweep (92 calls in 66 files).
      if (/^\s+([A-Za-z_][A-Za-z0-9_.]*\.)?cleanup\(\);/.test(line)) bare.push(`${path.relative(REPO, file)}:${i + 1}`);
    });
  }
  expect(bare).toEqual([]);
});
