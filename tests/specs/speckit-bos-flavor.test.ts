// spec-kit · BOS reads spec-kit's releases (091 T003, design §1).
//
//   npm run test:unit -- tests/specs/speckit-bos-flavor.test.ts
//
// The flavor's core skills are upstream's commands, so a spec-kit release must
// reach the flavor as it reaches vanilla: its content roots are the active
// release's `flavors/bos`, then the pack's. Its templates mount stands in for
// upstream's `.specify/` (the `bos` script variant points `.specify/` at it),
// so it is the flavor's own files (BOS's preset, `extensions.yml`) over
// spec-kit's runtime — the release's, then the pack's. Before 091 the flavor
// was "not updatable", and no release ever reached a templates mount: they
// were mounted from the pack alone.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { listSpecifications } from "../../src/lib/specs/pipeline";
import { listMethodSkills } from "../../src/lib/agent/skills/method-skills";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { builtinPackRoot } from "../../src/lib/specs/method/builtin-pack";
import { methodContentRoots, releaseStatus } from "../../src/lib/specs/method/releases";
import { remountMethodTemplates } from "../../src/lib/specs/spec-mount";
import { readText } from "../../src/os/vfs";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("speckit-bos-flavor");
  __resetMethodsForTest();
  await ensureBuiltinMethod();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

/** An activated spec-kit release, as `activateRelease` leaves one. */
function activateFakeRelease(version: string, files: Record<string, string>): string {
  const dir = join(env.dir, "method-releases", "spec-kit");
  const root = join(dir, version);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  writeFileSync(join(dir, "active.json"), JSON.stringify({ active: version }));
  return root;
}

const FLAVOR = () => join(builtinPackRoot(), "flavors", "bos");

test("the flavor updates with spec-kit: its releases are spec-kit's", async () => {
  const status = await releaseStatus("spec-kit-bos");
  expect(status.pack).toBe("spec-kit");
  expect(status.updatable).toBe(true);
});

test("its content roots are the active release's flavors/bos, then the pack's", async () => {
  expect(await methodContentRoots("spec-kit-bos")).toEqual([FLAVOR()]);
  const release = activateFakeRelease("9.9.9", { "flavors/bos/skills/speckit-plan/SKILL.md": "released\n" });
  expect(await methodContentRoots("spec-kit-bos")).toEqual([join(release, "flavors", "bos"), FLAVOR()]);
  expect(await methodContentRoots("spec-kit")).toEqual([release, builtinPackRoot()]);
});

test("its templates mount is upstream's .specify/: BOS's preset and hooks over spec-kit's runtime", async () => {
  await remountMethodTemplates();
  const spec = await readText("/Methods/spec-kit-bos/templates/templates/spec-template.md");
  expect(spec, "the BOS preset replaces upstream's spec template").toContain("**App Target**");
  expect(await readText("/Methods/spec-kit-bos/templates/extensions.yml")).toContain("speckit.bos.design");
  const plan = await readText("/Methods/spec-kit-bos/templates/templates/plan-template.md");
  expect(plan, "the rest is spec-kit's runtime").toBe(await readText("/Methods/spec-kit/templates/plan-template.md"));
});

test("an activated release reaches both mounts with no remount", async () => {
  await remountMethodTemplates();
  activateFakeRelease("9.9.9", { "runtime/templates/plan-template.md": "released plan\n" });
  expect(await readText("/Methods/spec-kit/templates/plan-template.md")).toBe("released plan\n");
  expect(await readText("/Methods/spec-kit-bos/templates/templates/plan-template.md")).toBe("released plan\n");
  expect(await readText("/Methods/spec-kit-bos/templates/templates/spec-template.md"), "BOS's preset still wins").toContain("**App Target**");
});

// The flavor's phases (091 T005, design §4): upstream's nine plus BOS's four
// steps, each naming the skill that runs it. BOS's steps are optional hooks, so
// a unit without their artifacts reads `na`, never pending for ever (SC-003) —
// except where the pipeline owes the step: a design is reviewed, and a finished
// implementation is tested. `design` is optional now (D4), and `converge` is
// upstream's (it appends tasks; D3) — nothing reads `discrepancies.md`.
const PHASES = [
  ["constitution", "speckit-constitution"],
  ["specify", "speckit-specify"],
  ["clarify", "speckit-clarify"],
  ["checklist", "speckit-checklist"],
  ["ui-design", "speckit-bos-ui-design"],
  ["design", "speckit-bos-design"],
  ["review", "speckit-bos-review"],
  ["plan", "speckit-plan"],
  ["tasks", "speckit-tasks"],
  ["analyze", "speckit-analyze"],
  ["implement", "speckit-implement"],
  ["test", "speckit-bos-test"],
  ["converge", "speckit-converge"],
];

function unitFile(rel: string, body: string): void {
  const p = join(specsRoot(), "user-specs", "apps", "001-search", rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}

async function states(): Promise<Record<string, string>> {
  const s = (await listSpecifications()).find((u) => u.path === "user-specs/apps/001-search");
  expect(s, "the unit is listed").toBeDefined();
  return Object.fromEntries(s!.phases.map((p) => [p.id, p.state]));
}

test.describe("the flavor's phases", () => {
  test.beforeEach(async () => {
    await ensureStores();
    mkdirSync(join(specsRoot(), "user-specs", "apps"), { recursive: true });
    writeFileSync(join(specsRoot(), "user-specs", "apps", "project.json"), JSON.stringify({ label: "Apps" }));
  });

  test("upstream's nine and BOS's four, in order, each run by its skill; spec-kit · BOS is driven by its adapter", async () => {
    const d = getMethod("spec-kit-bos")!;
    expect(d.phases.map((p) => [p.id, ...(p.skills ?? [])])).toEqual(PHASES);
    expect(d.phases.every((p) => !p.instructions), "no phase reads a prompt file: its skill is the prompt").toBe(true);
    expect(d.driverSkill).toBe("speckit-bos-flavor");
    const skills = new Set((await listMethodSkills("spec-kit-bos")).map((s) => s.id));
    expect(PHASES.map(([, skill]) => skill).filter((s) => !skills.has(s)), "every phase's skill ships").toEqual([]);
  });

  test("a new spec: BOS's steps read n/a, not pending", async () => {
    unitFile("spec.md", "# Search\n");
    const s = await states();
    expect(s).toMatchObject({ specify: "done", "ui-design": "na", design: "na", review: "na", checklist: "na", plan: "pending", tasks: "na", implement: "na", test: "na", converge: "na" });
  });

  test("a design is owed its review; a review completes it", async () => {
    unitFile("spec.md", "# Search\n");
    unitFile("design.md", "# Design\n");
    expect(await states()).toMatchObject({ design: "done", review: "pending" });
    unitFile("review.md", "# Review\n");
    expect(await states()).toMatchObject({ review: "done" });
  });

  test("a finished implementation is owed its test; only a passing record completes it", async () => {
    unitFile("spec.md", "# Search\n");
    unitFile("plan.md", "# Plan\n");
    unitFile("tasks.md", "- [x] T001\n- [ ] T002\n");
    expect(await states()).toMatchObject({ tasks: "done", implement: "pending", test: "na" });
    unitFile("tasks.md", "- [x] T001\n- [x] T002\n");
    expect(await states()).toMatchObject({ implement: "done", test: "pending" });
    unitFile("test-results.md", "**Status**: FAILED\n");
    expect(await states()).toMatchObject({ test: "pending" });
    unitFile("test-results.md", "**Status**: PASSED\n");
    expect(await states()).toMatchObject({ test: "done" });
  });

  // `exists` is a listing check over the unit's files (EvalUnit.names: "file
  // names directly in the unit's directory"). Every caller fed it the unit's
  // `.md` files only, so a mockup.html was never seen and ui-design (051) could
  // never read done — for a BOS spec or an app.
  test("a mockup completes UI design, and an app's checklists complete its checklist step", async () => {
    unitFile("spec.md", "# Search\n");
    unitFile("mockup.html", "<html></html>\n");
    expect(await states()).toMatchObject({ "ui-design": "done" });

    const root = makeMarketplace(env.dir, "own");
    const item = join(root, "items", "widget");
    mkdirSync(join(item, "spec", "checklists"), { recursive: true });
    writeFileSync(join(item, "spec", "spec.md"), "# Widget\n");
    writeFileSync(join(item, "spec", "mockup.html"), "<html></html>\n");
    writeFileSync(join(item, "spec", "checklists", "ux.md"), "- [ ] CHK001\n");
    mkdirSync(join(env.dir, "system"), { recursive: true });
    symlinkSync(item, join(env.dir, "system", "widget"));
    const app = (await listSpecifications()).find((u) => u.path === "item-widget");
    expect(app, "the app is listed").toBeDefined();
    expect(Object.fromEntries(app!.phases.map((p) => [p.id, p.state]))).toMatchObject({ "ui-design": "done", checklist: "done" });
  });

  test("checklists complete the checklist step; converge reads no discrepancies file", async () => {
    unitFile("spec.md", "# Search\n");
    unitFile("checklists/ux.md", "- [ ] CHK001\n");
    writeFileSync(join(specsRoot(), "user-specs", "discrepancies.md"), "user-specs/apps/001-search drifted\n");
    expect(await states()).toMatchObject({ checklist: "done", converge: "na" });
  });
});
