import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import * as consent from "../../src/lib/self-heal/consent";
import { createCase, getCase, updateCase } from "../../src/lib/self-heal/store";
import { computeFailureSignature } from "../../src/lib/self-heal/signature";
import { useSelfHealTestRoot } from "./_test-env";
import type { ProposedEdit, TriggerContext } from "../../src/lib/self-heal/types";

// 031-self-healing FR-010 — a class-b skill edit that targets a BUNDLED SUB-FILE.
//
// Reproduction (case 0062). The Diagnostician correctly diagnosed a gap in
// `bos-domain/references/design.md` and proposed the exact before/after text out
// of THAT file. Approve failed with:
//
//     Search text not found in "bos-domain".
//
// because the apply path only ever patched the SKILL.md body:
//
//     // src/lib/self-heal/consent.ts
//     const result = await patchSkill(edit.target, edit.before, edit.after);
//     // src/lib/agent/skills/store.ts
//     if (!skill.content.includes(find)) return { error: `Search text not found in "${skill.name}".` };
//
// `skill.content` is the SKILL.md body only — the `files`/`references`/`scripts`
// assets are carried on the Skill object and were never searched. So an
// anchor living in a reference doc was STRUCTURALLY unapprovable.
//
//     npm run test:unit -- tests/self-heal/consent-skill-subfile.test.ts

const ctx: TriggerContext = { trigger: "hard-error", toolName: "file_read", errorMessage: "skill gap in a reference doc" };

async function caseWith(edit: ProposedEdit): Promise<string> {
  const record = await createCase({
    trigger: "hard-error",
    title: "t",
    signature: computeFailureSignature(ctx),
    context: ctx,
  });
  await updateCase(record.id, { status: "awaiting-consent", scopeClass: "b", proposedEdit: edit });
  return record.id;
}

const SKILL_ID = "demo-subfile-skill";

/** Seed a skill directory with a SKILL.md body plus any number of bundled
 *  sub-files, addressed by relative path exactly as the skill itself would
 *  (`references/design.md`, `scripts/run.py`, `assets/tpl.md`). */
function seedSkill(dir: string, body: string, subFiles: Record<string, string> = {}): { skillMd: string; sub: (rel: string) => string } {
  const skillDir = join(dir, "skills", SKILL_ID);
  mkdirSync(skillDir, { recursive: true });
  const skillMd = join(skillDir, "SKILL.md");
  writeFileSync(skillMd, `---\nname: ${SKILL_ID}\ndescription: a skill with bundled files\n---\n\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(subFiles)) {
    const abs = join(skillDir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return { skillMd, sub: (rel: string) => join(skillDir, rel) };
}

/** The SKILL.md body, without its frontmatter. Every `saveSkill` re-serializes
 *  the frontmatter (it fills in `created_by`), so byte-identity of the whole
 *  file would pin that pre-existing round-trip rather than "the body was not
 *  touched", which is the thing these tests are actually about. */
function bodyOf(skillMd: string): string {
  return skillMd.split(/^---$/m).slice(2).join("---");
}

test.describe("applyApprovedEdit — class b against a bundled sub-file", () => {
  test("an anchor that exists only in a references/ file is applied to that file", async () => {
    const root = useSelfHealTestRoot("consent-subfile-ref");
    try {
      const { skillMd, sub } = seedSkill(root.dir, "Read references/design.md before starting.", {
        "references/design.md": "## How to run it\n\nRun `npm start`.\n",
      });
      const bodyBefore = bodyOf(readFileSync(skillMd, "utf8"));
      const caseId = await caseWith({
        artifactType: "skill",
        target: SKILL_ID,
        before: "Run `npm start`.",
        after: "Run `npm run dev` (never `npm start` — it needs a build).",
      });

      const outcome = await consent.applyApprovedEdit(caseId);
      expect(outcome.ok).toBe(true);

      expect(readFileSync(sub("references/design.md"), "utf8")).toContain("npm run dev");
      // The body is untouched — only the one sub-file changed.
      expect(bodyOf(readFileSync(skillMd, "utf8"))).toBe(bodyBefore);

      const record = await getCase(caseId);
      expect(record?.status).toBe("applied");
    } finally {
      await root.cleanup();
    }
  });

  test("an anchor in the SKILL.md body still patches the body (regression guard)", async () => {
    const root = useSelfHealTestRoot("consent-subfile-body");
    try {
      const { skillMd, sub } = seedSkill(root.dir, 'Always call file_read({path:"~/docs/x"}).', {
        "references/design.md": "Unrelated reference content.\n",
      });
      const refBefore = readFileSync(sub("references/design.md"), "utf8");
      const caseId = await caseWith({
        artifactType: "skill",
        target: SKILL_ID,
        before: 'file_read({path:"~/docs/x"})',
        after: 'file_read({path:"/Documents/x"})',
      });

      const outcome = await consent.applyApprovedEdit(caseId);
      expect(outcome.ok).toBe(true);
      expect(readFileSync(skillMd, "utf8")).toContain('file_read({path:"/Documents/x"})');
      expect(readFileSync(skillMd, "utf8")).not.toContain("~/docs/x");
      expect(readFileSync(sub("references/design.md"), "utf8")).toBe(refBefore);
      expect((await getCase(caseId))?.status).toBe("applied");
    } finally {
      await root.cleanup();
    }
  });

  test("an explicit `file` wins over another sub-file that carries the same text", async () => {
    const root = useSelfHealTestRoot("consent-subfile-named");
    try {
      const { sub } = seedSkill(root.dir, "A body with none of it.", {
        "references/design.md": "The shared anchor line.\n",
        "references/other.md": "The shared anchor line.\n",
      });
      const caseId = await caseWith({
        artifactType: "skill",
        target: SKILL_ID,
        file: "references/design.md",
        before: "The shared anchor line.",
        after: "The corrected anchor line.",
      });

      const outcome = await consent.applyApprovedEdit(caseId);
      expect(outcome.ok).toBe(true);
      expect(readFileSync(sub("references/design.md"), "utf8")).toContain("The corrected anchor line.");
      // The ambiguous sibling is left exactly as it was.
      expect(readFileSync(sub("references/other.md"), "utf8")).toBe("The shared anchor line.\n");
      expect((await getCase(caseId))?.status).toBe("applied");
    } finally {
      await root.cleanup();
    }
  });

  test("an anchor present in TWO sub-files with no `file` is refused as ambiguous and writes nothing", async () => {
    const root = useSelfHealTestRoot("consent-subfile-ambiguous");
    try {
      const { skillMd, sub } = seedSkill(root.dir, "A body with none of it.", {
        "references/design.md": "The shared anchor line.\n",
        "scripts/run.sh": "# The shared anchor line.\n",
      });
      const skillMdBefore = readFileSync(skillMd, "utf8");
      const caseId = await caseWith({
        artifactType: "skill",
        target: SKILL_ID,
        before: "The shared anchor line.",
        after: "The corrected anchor line.",
      });

      const outcome = await consent.applyApprovedEdit(caseId);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        // Never a guess: the error names BOTH candidates so the Diagnostician
        // (or the user) can pin the edit with `file`.
        expect(outcome.error).toContain("references/design.md");
        expect(outcome.error).toContain("scripts/run.sh");
      }
      expect(readFileSync(sub("references/design.md"), "utf8")).toBe("The shared anchor line.\n");
      expect(readFileSync(sub("scripts/run.sh"), "utf8")).toBe("# The shared anchor line.\n");
      expect(readFileSync(skillMd, "utf8")).toBe(skillMdBefore);

      const record = await getCase(caseId);
      expect(record?.status).toBe("awaiting-consent");
      expect(record?.timeline.at(-1)?.note).toContain("could not be applied");
    } finally {
      await root.cleanup();
    }
  });

  test("an anchor in no file at all still reports the original not-found error", async () => {
    const root = useSelfHealTestRoot("consent-subfile-miss");
    try {
      seedSkill(root.dir, "A body with none of it.", { "references/design.md": "Nor this.\n" });
      const caseId = await caseWith({
        artifactType: "skill",
        target: SKILL_ID,
        before: "text that is nowhere in this skill",
        after: "replacement",
      });

      const outcome = await consent.applyApprovedEdit(caseId);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toBe(`Search text not found in "${SKILL_ID}".`);
      expect((await getCase(caseId))?.status).toBe("awaiting-consent");
    } finally {
      await root.cleanup();
    }
  });
});
