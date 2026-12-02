// BOS started WITHOUT a Supervisor, with an app still on spec-kit's one-spec
// layout (`items/<id>/spec/spec.md`), says so, naming the command (092). The
// Supervisor migrates it at its own startup; run without one, nothing would,
// and the app would read as one spec that can never get a second feature.
//
//   npm run test:unit -- tests/boot/legacy-speckit-apps.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";

const STEP = "speckit-apps-layout";
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("legacy-speckit-apps");
});
test.afterEach(() => env.cleanup());

const boot = () => runBootSteps(bootSteps().filter((s) => s.name === STEP), { error: () => undefined });

function app(files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(env.dir, "user-marketplaces", "own", "items", "blocks", rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
  }
}

test("an app on the one-spec layout fails the step, naming the command", async () => {
  app({ "spec/spec.md": "# Blocks\n" });
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([STEP]);
  expect(report.failed[0].error).toContain("node tools/migrate/092-speckit-apps.mjs");
});

test("a migrated app boots", async () => {
  app({ "specs/spec-store.json": JSON.stringify({ workflow: "spec-kit-bos" }), "specs/001-blocks/spec.md": "# Blocks\n" });
  expect((await boot()).failed).toEqual([]);
});

test("standalone boot also refuses an unmigrated app in a symlinked marketplace", async () => {
  app({ "spec/spec.md": "# Linked Blocks\n" });
  const registration = join(env.dir, "user-marketplaces", "own");
  const checkout = join(env.dir, "linked-checkout");
  renameSync(registration, checkout);
  symlinkSync(checkout, registration, "dir");
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([STEP]);
  expect(report.failed[0].error).toContain(join(registration, "items", "blocks"));
  expect(report.failed[0].error).toContain("node tools/migrate/092-speckit-apps.mjs");
});
