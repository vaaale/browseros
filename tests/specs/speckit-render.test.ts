// spec-kit's commands rendered as skills, exactly as upstream renders them (090 FR-002, SC-001).
//
//   npm run test:unit -- tests/specs/speckit-render.test.ts
//
// Upstream ships no skills: its Python CLI renders `templates/commands/<cmd>.md`
// into `speckit-<cmd>` skills at `specify init` (Claude integration: frontmatter
// rebuilt, `{SCRIPT}` filled with the bash script, `/memory/` qualified as
// `.specify/memory/`, `__SPECKIT_COMMAND_<CMD>__` → `/speckit-<cmd>`, a note on
// hook command names, argument hints, the invocation flags). BOS renders the
// same way when it stages a release, so a vanilla project in BOS reads exactly
// what upstream gives every other agent.
//
// The oracle is upstream's own output: `specify init proj --integration claude
// --script sh` run at v1.4.5 (6ba8bee), checked in under
// tests/fixtures/speckit-1.4.5/claude-skills/. The one permitted difference is
// BOS's provenance line.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderCommandSkill, RENDERED_BY } from "../../src/lib/specs/method/speckit/render";
import { readExtensionManifest, renderExtensionSkills } from "../../src/lib/specs/method/speckit/extensions";

const FIX = join(__dirname, "..", "fixtures", "speckit-1.4.5");
const COMMANDS = join(FIX, "tag", "templates", "commands");

const commands = readdirSync(COMMANDS).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""));

test("all nine core commands are in the fixture", () => {
  expect(commands.sort()).toEqual(["analyze", "checklist", "clarify", "constitution", "converge", "implement", "plan", "specify", "tasks"]);
});

for (const cmd of commands) {
  test(`speckit-${cmd} equals upstream's own rendering, apart from BOS's provenance line`, () => {
    const rendered = renderCommandSkill({ name: cmd, template: readFileSync(join(COMMANDS, `${cmd}.md`), "utf8"), version: "1.4.5" });
    expect(rendered.id).toBe(`speckit-${cmd}`);
    expect(rendered.content, "BOS names itself in the metadata").toContain(`  ${RENDERED_BY}\n`);
    const upstream = readFileSync(join(FIX, "claude-skills", `speckit-${cmd}`, "SKILL.md"), "utf8");
    expect(rendered.content.replace(`  ${RENDERED_BY}\n`, "")).toBe(upstream);
  });
}

const EXTENSIONS = ["agent-context", "assess", "bug", "git", "github"];

for (const id of EXTENSIONS) {
  test(`the ${id} extension's commands equal upstream's own rendering, apart from BOS's provenance line`, () => {
    const dir = join(FIX, "tag", "extensions", id);
    const manifest = readExtensionManifest(readFileSync(join(dir, "extension.yml"), "utf8"), `${id}/extension.yml`);
    const skills = renderExtensionSkills(manifest, (rel) => readFileSync(join(dir, rel), "utf8"));
    expect(skills.length).toBeGreaterThan(0);
    for (const skill of skills) {
      const upstream = readFileSync(join(FIX, "with-extensions", "skills", skill.id, "SKILL.md"), "utf8");
      expect(skill.content.replace(`  ${RENDERED_BY}\n`, ""), skill.id).toBe(upstream);
    }
  });
}

test("every extension skill upstream installed is rendered", () => {
  const rendered = EXTENSIONS.flatMap((id) => {
    const dir = join(FIX, "tag", "extensions", id);
    const m = readExtensionManifest(readFileSync(join(dir, "extension.yml"), "utf8"), id);
    return renderExtensionSkills(m, (rel) => readFileSync(join(dir, rel), "utf8")).map((s) => s.id);
  });
  expect(rendered.sort()).toEqual(readdirSync(join(FIX, "with-extensions", "skills")).sort());
});
