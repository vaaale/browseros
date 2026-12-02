// BOS started WITHOUT a Supervisor, with a registered repository still on
// spec-kit's earlier layout (store at `<repo>/specs/`), says so, naming the
// command (090). The Supervisor migrates it at its own startup; run without
// one, nothing would, and `spec-kit` now reads upstream's layout: the
// repository's specs would list as nothing, with no word why.
//
//   npm run test:unit -- tests/boot/legacy-speckit-repositories.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { bootSteps } from "../../src/lib/boot/steps";
import { runBootSteps } from "../../src/lib/boot/run-steps";

const STEP = "speckit-repositories-layout";
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("legacy-speckit-repositories");
});
test.afterEach(() => env.cleanup());

const boot = () => runBootSteps(bootSteps().filter((s) => s.name === STEP), { error: () => undefined });

function repository(storeDir: string, binding: Record<string, string>): void {
  const repo = join(env.dir, "repositories", "shop");
  const store = storeDir ? join(repo, storeDir) : repo;
  mkdirSync(store, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(store, "spec-store.json"), JSON.stringify({ label: "shop", owner: "user", writable: true, kind: "arbitrary", ...binding }));
  mkdirSync(join(env.dir, "specs"), { recursive: true });
  symlinkSync(store, join(env.dir, "specs", "shop"));
}

test("a spec-kit repository on the earlier layout fails the step, naming the command", async () => {
  repository("specs", { method: "spec-kit" });
  const report = await boot();
  expect(report.failed.map((f) => f.name)).toEqual([STEP]);
  expect(report.failed[0].error).toContain("node tools/migrate/090-speckit-repositories.mjs");
});

test("a migrated one, or one on upstream's layout, boots", async () => {
  repository("specs", { workflow: "spec-kit-bos" });
  expect((await boot()).failed).toEqual([]);
});

test("so does upstream's own layout", async () => {
  repository("", { workflow: "spec-kit" });
  expect((await boot()).failed).toEqual([]);
});
