// 086 FR-004: BOS refuses to start without the shared-mime-info database, naming
// the package — rather than fall back to a table of its own and quietly type files
// differently on one host than another.
//
//   npm run test:unit -- tests/boot/mime-database.test.ts
//
// Driven through runBootSteps with the REAL step list.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";
import { _resetMimeDatabaseForTests } from "../../src/lib/mime/database";
import { BASIC, makeMimeDb } from "../mime/_fixture";

const STEP = "mime-database";
const boot = () => runBootSteps(bootSteps().filter((s) => s.name === STEP), { error: () => undefined });

test.afterEach(() => {
  delete process.env.BOS_MIME_DIR;
  _resetMimeDatabaseForTests();
});

test("a host without the database fails the step, naming the package and the file", async () => {
  process.env.BOS_MIME_DIR = "/nonexistent/mime";
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([STEP]);
  expect(report.failed[0].error).toMatch(/shared-mime-info[\s\S]*\/nonexistent\/mime\/globs2/);
});

test("a host with it boots", async () => {
  const db = makeMimeDb(BASIC);
  try {
    process.env.BOS_MIME_DIR = db.dir;
    expect((await boot()).failed).toEqual([]);
  } finally {
    db.remove();
  }
});
