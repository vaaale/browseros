// The unit run's teardown fails the run on any recorded non-streamed model
// request (spec 056 FR-007, FR-019; design §3.9). A throwing global teardown
// fails a Playwright run — so a violation fails the suite even when the test
// that made it caught the guard's 400.
//   npm run test:unit -- tests/unit-global-teardown.test.ts

import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRun } from "./_unit-global-teardown";

let dir: string;
test.beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "unit-teardown-"));
});
test.afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a recorded violation fails the run, naming the request", async () => {
  const log = join(dir, "violations.log");
  writeFileSync(log, "http://127.0.0.1:1/v1/messages\t{\"model\":\"m\"}\n");
  await expect(checkRun({ scratchRoot: dir, modelCallLog: log })).rejects.toThrow(/non-streamed model request[\s\S]*http:\/\/127\.0\.0\.1:1\/v1\/messages/i);
});

test("an empty or absent log passes", async () => {
  const log = join(dir, "violations.log");
  await expect(checkRun({ scratchRoot: dir, modelCallLog: log })).resolves.toBeUndefined();
  writeFileSync(log, "");
  await expect(checkRun({ scratchRoot: dir, modelCallLog: log })).resolves.toBeUndefined();
});
