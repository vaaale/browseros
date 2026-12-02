// 048 T019 / FR-024 — a skill directory is carried AS IT IS.
//
// BOS's skill model knew two subdirectories, `scripts/` and `references/`.
// BMAD's 30 skills use six more plus loose root files, and the templates that
// make half those skills work live in `assets/`. Reading through an allowlist
// would have carried nothing it had not been taught, silently — the same
// allowlist failure this codebase produced twice in one day (a store manifest
// dropping `workflow`, and a pack declaring a templates dir nobody checked).
//
// Since 073 a method's skills are read IN PLACE from the pack
// (`skills/method-skills.ts`) — no seeding, no copy — through the same reader
// as the library, so this is asserted on that read.
//
//   npm run test:unit -- tests/agent/skill-files.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";

function write(root: string, rel: string, body: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}

/** A skill laid out the way BMAD actually lays one out. */
function bmadShapedSkill(dir: string): void {
  write(dir, "SKILL.md", "---\nname: bmad-prd\ndescription: Create a PRD\n---\n\n# BMad PRD\n");
  write(dir, "customize.toml", '[workflow]\npersistent_facts = []\n');
  write(dir, "assets/prd-template.md", "# PRD Template\n");
  write(dir, "assets/prd-validation-checklist.md", "- [ ] testable\n");
  write(dir, "assets/validation-report-template.html", "<html></html>\n");
  write(dir, "references/validate.md", "How to validate.\n");
  write(dir, "references/headless.md", "Headless mode.\n");
  write(dir, "scripts/helper.py", "print('hi')\n");
  // The five shapes an allowlist would have dropped:
  write(dir, "steps/step-01-clarify.md", "Clarify.\n");
  write(dir, "review-prompts/lens-a.md", "Lens A.\n");
  write(dir, "templates/inner.md", "Inner.\n");
  write(dir, "agents/sub.md", "Sub-agent body.\n");
  write(dir, "workflow.md", "The workflow.\n");
  // Build output, which must NOT be carried.
  write(dir, "scripts/__pycache__/helper.cpython-313.pyc", "\x00binary\n");
  write(dir, "__pycache__/stale.pyc", "\x00binary\n");
  write(dir, ".hidden", "no\n");
}

import { methodPackDescriptor } from "../../e2e/_fixtures/method-pack";
import { registerMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

/** Register a pack `bmad` rooted at `<dir>/pack` with one BMAD-shaped skill. */
function packWithSkill(dir: string, skillId = "bmad-prd", shape: (d: string) => void = bmadShapedSkill): string {
  __resetMethodsForTest();
  const root = join(dir, "pack");
  shape(join(root, "skills", skillId));
  registerMethod(methodPackDescriptor({ packId: "bmad" }) as unknown as MethodDescriptor, root);
  return root;
}

const EVERY_FILE = [
  "agents/sub.md",
  "assets/prd-template.md",
  "assets/prd-validation-checklist.md",
  "assets/validation-report-template.html",
  "customize.toml",
  "review-prompts/lens-a.md",
  "steps/step-01-clarify.md",
  "templates/inner.md",
  "workflow.md",
];

test("a BMAD-shaped method skill is read with every file, build output excluded", async () => {
  const { dir, cleanup } = useTestDataDir("skill-files-method");
  try {
    packWithSkill(dir);
    const { methodSkill } = await import("../../src/lib/agent/skills/method-skills");
    const found = await methodSkill("bmad", "bmad-prd");
    expect(found?.skill.files?.map((f) => f.name).sort(), "reported by RELATIVE PATH, no __pycache__").toEqual(EVERY_FILE);
    expect(found?.skill.scripts?.map((s) => s.name), "scripts stay their own field").toEqual(["helper.py"]);
    expect(found?.skill.references?.map((r) => r.name)).toEqual(["headless.md", "validate.md"]);
  } finally {
    await cleanup();
  }
});

test("the model and the agent-facing walk describe the same method skill", async () => {
  const { dir, cleanup } = useTestDataDir("skill-files-walk");
  try {
    packWithSkill(dir);
    const { methodSkill } = await import("../../src/lib/agent/skills/method-skills");
    const { listSkillFilesIn } = await import("../../src/lib/agent/skills/store");
    const found = await methodSkill("bmad", "bmad-prd");
    const walked = (await listSkillFilesIn(found!.dir, "bmad-prd")).filter((f) => !f.includes("__pycache__"));
    const modelled = [
      ...(found?.skill.files ?? []).map((f) => f.name),
      ...(found?.skill.scripts ?? []).map((f) => `scripts/${f.name}`),
      ...(found?.skill.references ?? []).map((f) => `references/${f.name}`),
    ];
    expect(modelled.sort()).toEqual(walked.sort());
  } finally {
    await cleanup();
  }
});

test("editing a TEMPLATE in the pack is what the next read sees — there is no copy to go stale", async () => {
  const { dir, cleanup } = useTestDataDir("skill-files-edit");
  try {
    const root = packWithSkill(dir);
    write(join(root, "skills", "bmad-prd"), "assets/prd-template.md", "# PRD Template v2\n");
    const { methodSkill } = await import("../../src/lib/agent/skills/method-skills");
    const found = await methodSkill("bmad", "bmad-prd");
    expect(found?.skill.files?.find((f) => f.name === "assets/prd-template.md")?.content).toBe("# PRD Template v2\n");
  } finally {
    await cleanup();
  }
});

test("a method skill with no extra files reports none — nothing invented", async () => {
  const { dir, cleanup } = useTestDataDir("skill-files-additive");
  try {
    packWithSkill(dir, "plain", (d) => {
      write(d, "SKILL.md", "---\nname: plain\ndescription: Plain\n---\n\nBody.\n");
      write(d, "references/one.md", "One.\n");
    });
    const { methodSkill } = await import("../../src/lib/agent/skills/method-skills");
    const found = await methodSkill("bmad", "plain");
    expect(found?.skill.references?.map((r) => r.name)).toEqual(["one.md"]);
    expect(found?.skill.files).toEqual([]);
  } finally {
    await cleanup();
  }
});
