// BOS started WITHOUT a Supervisor on data still in the pre-071 layout says so,
// naming the command, and loads nothing from the user's marketplaces (071 T018,
// design §11, Resolved question 2).
//
//   npm run test:unit -- tests/boot/legacy-marketplace-layout.test.ts
//
// The Supervisor migrates `data/user-apps` at its own startup, before base
// boots. Run without one (`npm run dev` alone), nothing would — and no code
// special-cases the old path any more, so every app of the user's would read
// as third-party: plugins refused, services not started, apps sandboxed, with
// no word about why. Rather than carry a second copy of the migration here, the
// boot step fails naming `node tools/migrate/071-user-marketplaces.mjs`, and
// the steps that load item code are skipped with that as their reason.
//
// Driven through runBootSteps with the REAL step list, in its real order.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";

const LAYOUT = "user-marketplaces-layout";
const ITEM_CODE = ["installed-method-packs", "item-plugins", "service-registry"];

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("legacy-marketplace-layout");
});
test.afterEach(() => env.cleanup());

const boot = () => runBootSteps(bootSteps().filter((s) => s.name === LAYOUT || ITEM_CODE.includes(s.name)), { error: () => undefined });

test("the old layout fails the boot step, naming the command, and item code is not loaded", async () => {
  mkdirSync(join(env.dir, "user-apps", "items"), { recursive: true });
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([LAYOUT]);
  expect(report.failed[0].error).toContain("node tools/migrate/071-user-marketplaces.mjs");
  expect(report.skipped.map((s) => s.name).sort()).toEqual([...ITEM_CODE].sort());
});

test("the new layout boots", async () => {
  mkdirSync(join(env.dir, "user-marketplaces", "mine"), { recursive: true });
  const report = await boot();
  expect(report.failed.filter((f) => f.name === LAYOUT)).toEqual([]);
  expect(report.skipped).toEqual([]);
});
