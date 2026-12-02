// A user workflow and a phase's instructions are written atomically under data/.
//
//   npm run test:unit -- tests/specs/method-writes-atomic.test.ts
//
// The reproduction: `writeUserWorkflow` and `writePhaseInstructions` wrote with
// a plain `fs.writeFile`, which truncates the file IN PLACE. A data clone
// (DataFS, a preview's data) shares canonical files by HARDLINK, and the
// contract that keeps that safe is that every write under data/ makes a new
// inode (`writeFileAtomic`): an in-place write reached through the clone's link
// changed the canonical copy too — and a failed one left it empty.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { linkSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-writes-atomic");
  __resetMethodsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

/** Hardlink `file` to a "canonical" copy elsewhere, as a data clone does. */
function canonicalTwin(file: string): string {
  const dir = join(env.dir, "canonical");
  mkdirSync(dir, { recursive: true });
  const twin = join(dir, "twin");
  linkSync(file, twin);
  return twin;
}

test("editing a fork never mutates a file it shares by hardlink", async () => {
  ensureBuiltinMethod();
  const { forkWorkflow, registerUserWorkflows } = await import("../../src/lib/specs/method/user-workflows");
  await forkWorkflow("spec-kit", "lean");
  await registerUserWorkflows();
  const file = join(env.dir, "workflows", "lean", "workflow.json");
  const twin = canonicalTwin(file);
  const before = readFileSync(twin, "utf8");
  const { applyWorkflowEdit } = await import("../../src/lib/specs/method/authoring");
  await applyWorkflowEdit("lean", { op: "setOptional", id: "clarify", optional: true }, 1);
  expect(readFileSync(file, "utf8"), "the edit landed").toContain('"optional": true');
  expect(readFileSync(twin, "utf8"), "the canonical copy is untouched").toBe(before);
});

test("rewriting a phase's instructions never mutates a file it shares by hardlink", async () => {
  ensureBuiltinMethod();
  const { writePhaseInstructions } = await import("../../src/lib/specs/method/instructions");
  await writePhaseInstructions("spec-kit", "specify", "first\n");
  const file = join(env.dir, "method-packs", "spec-kit", "instructions", "specify.md");
  const twin = canonicalTwin(file);
  await writePhaseInstructions("spec-kit", "specify", "second\n");
  expect(readFileSync(file, "utf8")).toBe("second\n");
  expect(readFileSync(twin, "utf8"), "the canonical copy is untouched").toBe("first\n");
});
