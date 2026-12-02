// A skill whose bundled files cannot be read fails to load or edit — naming the
// file within the skill, never the host path — rather than passing for a skill
// with fewer files.
//
// skill_load already failed here (getSkill walks the whole skill and does not
// swallow), but its error named `/home/…/data/skills/<id>/references` — the
// host path an agent then takes to file_read (see skill-read-file-errors).
//
//   npm run test:unit -- tests/agent/skill-load-unreadable-files.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { skillsTools } from "../../src/lib/assistant/tools/server/skills";
import type { ToolContext } from "../../src/lib/assistant/tools";

const SKILL_ID = "demo-unreadable-skill";

function fakeCtx(): ToolContext {
  return {
    signal: new AbortController().signal,
    conversationId: "test-conversation",
    agentId: "test-agent",
    onEvent: () => {},
    elicit: async () => "",
    delegationDepth: 0,
    runId: "test-run",
  };
}

test("a skill whose references folder cannot be read fails to load, naming why", async () => {
  test.skip(process.getuid?.() === 0, "root reads a mode-000 folder");
  const { dir, cleanup } = useTestDataDir("skill-load-unreadable");
  const references = join(dir, "skills", SKILL_ID, "references");
  try {
    mkdirSync(references, { recursive: true });
    writeFileSync(join(dir, "skills", SKILL_ID, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: d\n---\n\nRead references/a.md.\n`);
    writeFileSync(join(references, "a.md"), "a\n");
    chmodSync(references, 0o000);

    const out = String(await skillsTools().skill_load.execute!({ skill: SKILL_ID }, fakeCtx()));
    expect(out).toMatch(/^Error: skill_load: EACCES/);
    expect(out).not.toContain(dir);
  } finally {
    chmodSync(references, 0o755);
    await cleanup();
  }
});

// The reference path writes back what it read. `readAssetsDir` skipped a
// reference it could not read (`catch { /* skip */ }`), and `writeAssetsDir`
// removes every file in `references/` that is not in the list it is handed — so
// editing ANY other part of the skill deleted the unreadable reference.
test("a reference that cannot be read survives an edit to another part of the skill", async () => {
  test.skip(process.getuid?.() === 0, "root reads a mode-000 file");
  const { dir, cleanup } = useTestDataDir("skill-unreadable-reference");
  const references = join(dir, "skills", SKILL_ID, "references");
  const locked = join(references, "locked.md");
  try {
    mkdirSync(references, { recursive: true });
    writeFileSync(join(dir, "skills", SKILL_ID, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: d\n---\n\nRead references/open.md.\n`);
    writeFileSync(join(references, "open.md"), "open\n");
    writeFileSync(locked, "locked\n");
    chmodSync(locked, 0o000);

    const out = String(
      await skillsTools().skill_write_file.execute!({ skill: SKILL_ID, path: "references/new.md", content: "new\n" }, fakeCtx()),
    );
    expect(out).toMatch(/^Error: skill_write_file: EACCES/);
    expect(out).toContain(`'references/locked.md' in skill "${SKILL_ID}"`);
    expect(existsSync(locked), "the unreadable reference is still there").toBe(true);
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o644);
    await cleanup();
  }
});

// Seeding hashes every skill in data/skills/ on the first lookup, and one it
// could not read aborted the whole pass — so loading a HEALTHY skill failed with
// the broken one's error. A skill nothing can read is left alone and logged; the
// rest of the library still loads and lists.
test("one unreadable skill does not take the others down with it", async () => {
  test.skip(process.getuid?.() === 0, "root reads a mode-000 folder");
  const { dir, cleanup } = useTestDataDir("skill-unreadable-neighbour");
  const brokenRefs = join(dir, "skills", "broken-skill", "references");
  try {
    mkdirSync(brokenRefs, { recursive: true });
    writeFileSync(join(dir, "skills", "broken-skill", "SKILL.md"), "---\nname: broken-skill\ndescription: d\n---\n\nbroken\n");
    chmodSync(brokenRefs, 0o000);
    mkdirSync(join(dir, "skills", SKILL_ID), { recursive: true });
    writeFileSync(join(dir, "skills", SKILL_ID, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: d\n---\n\nHealthy instructions.\n`);

    expect(String(await skillsTools().skill_load.execute!({ skill: SKILL_ID }, fakeCtx()))).toContain("Healthy instructions.");
    expect(String(await skillsTools().skill_list.execute!({}, fakeCtx()))).toContain(`- ${SKILL_ID}:`);
  } finally {
    chmodSync(brokenRefs, 0o755);
    await cleanup();
  }
});
