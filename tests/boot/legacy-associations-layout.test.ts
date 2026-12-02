// BOS started WITHOUT a Supervisor on data that still keeps its file-type and event
// choices in the pre-086 files says so, naming the command (086 FR-015) — the
// Supervisor migrates them at its own startup; run without one, nothing would, and
// BOS reads only `config/app-associations.json` now: every choice the user made
// would be gone without a word.
//
//   npm run test:unit -- tests/boot/legacy-associations-layout.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";

const STEP = "associations-layout";
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("legacy-associations-layout");
});
test.afterEach(() => env.cleanup());

const boot = () => runBootSteps(bootSteps().filter((s) => s.name === STEP), { error: () => undefined });
const put = (rel: string) => {
  mkdirSync(join(env.dir, rel, ".."), { recursive: true });
  writeFileSync(join(env.dir, rel), "{}");
};

test("a file-type selections file from before 086 fails the step, naming the command", async () => {
  put("system/file-handlers.json");
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([STEP]);
  expect(report.failed[0].error).toContain("node tools/migrate/086-app-associations.mjs");
  expect(report.failed[0].error).toContain("file-handlers.json");
});

test("so does an event preferences file", async () => {
  put("events/preferences.json");
  expect((await boot()).failed[0].error).toContain("preferences.json");
});

test("the new layout boots", async () => {
  put("config/app-associations.json");
  expect((await boot()).failed).toEqual([]);
});
