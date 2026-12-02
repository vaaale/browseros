// The BOS flavor's spec-kit skills are upstream's, with two lines of BOS (091 SC-001).
//
//   npm run test:unit -- tests/specs/speckit-flavor-render.test.ts
//
// spec-kit · BOS runs upstream's own commands — the same skills as vanilla —
// in homes that have no `.specify/` and cannot run upstream's scripts
// (user-specs Projects, the read-only system store, apps). Rendered with the
// `bos` script variant, a skill differs from vanilla's in exactly two ways:
//   - `{SCRIPT}` is the `speckit_script` tool, not a bash line;
//   - `.specify/` is the flavor's mount (`/Methods/spec-kit-bos/templates/`),
//     and the constitution is BOS's own.
// Undo those two and the skill must be byte-for-byte vanilla's — so nothing
// else of upstream's prompt is lost or changed for BOS.

import { test, expect } from "@playwright/test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { BOS_CONSTITUTION, BOS_SPECIFY_MOUNT, renderCommandSkill } from "../../src/lib/specs/method/speckit/render";
import { buildBosFlavorParts } from "../../src/lib/specs/method/speckit/stage";

const COMMANDS = join(__dirname, "..", "fixtures", "speckit-1.4.5", "tag", "templates", "commands");

for (const name of readdirSync(COMMANDS).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""))) {
  test(`speckit-${name}, BOS flavor: vanilla's skill but for the script line and .specify/ paths`, () => {
    const template = readFileSync(join(COMMANDS, `${name}.md`), "utf8");
    const vanilla = renderCommandSkill({ name, template, version: "1.4.5" }).content;
    const bos = renderCommandSkill({ name, template, version: "1.4.5" }, { script: "bos" }).content;
    // The body: upstream's frontmatter `compatibility` line names `.specify/`
    // as a requirement, which is a statement, not a path to read.
    const body = bos.slice(bos.indexOf("\n---\n", 4) + 5);
    expect(body, "no bash script line is left").not.toMatch(/\.specify\/scripts\/bash\//);
    expect(body, "and no .specify/ path BOS's homes do not have").not.toMatch(/(?<![\w/])\.specify\//);
    const undone = bos
      .replace(/`speckit_script ([a-z-]+)((?: [^`]*)?)`/g, (_m, script: string, args: string) => `\`.specify/scripts/bash/${script}.sh${args}\``)
      .replaceAll(BOS_CONSTITUTION, ".specify/memory/constitution.md")
      .replaceAll(BOS_SPECIFY_MOUNT, ".specify/");
    expect(undone).toBe(vanilla);
  });
}

test("a command with a script names the tool and the script", () => {
  const template = readFileSync(join(COMMANDS, "plan.md"), "utf8");
  const bos = renderCommandSkill({ name: "plan", template, version: "1.4.5" }, { script: "bos" }).content;
  expect(bos).toContain("`speckit_script setup-plan --json`");
  expect(bos).toContain(BOS_CONSTITUTION);
});

// The committed flavor is what the vendor tool builds (091 T002). Its BOS-owned
// parts — the extension's skills, the preset's templates, `extensions.yml` —
// are generated from `extensions/bos` and `presets/bos`; its core skills are
// upstream's commands rendered for BOS. A hand edit to a generated file, or a
// source edited without re-running `tools/speckit/vendor.ts`, fails here.
const FLAVOR = join(__dirname, "..", "..", "seed", "method-packs", "spec-kit", "flavors", "bos");

test("the flavor's BOS parts are its sources, built", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "speckit-bos-flavor-"));
  try {
    cpSync(join(FLAVOR, "extensions"), join(tmp, "extensions"), { recursive: true });
    cpSync(join(FLAVOR, "presets"), join(tmp, "presets"), { recursive: true });
    const written = await buildBosFlavorParts(tmp);
    expect(written.length).toBeGreaterThan(0);
    for (const file of written) {
      const rel = relative(tmp, file);
      expect(readFileSync(join(FLAVOR, rel), "utf8"), rel).toBe(readFileSync(file, "utf8"));
    }
    const built = new Set(written.map((f) => relative(tmp, f).split(sep)[1]).filter(Boolean));
    const committedBos = readdirSync(join(FLAVOR, "skills")).filter((s) => s.startsWith("speckit-bos-") && s !== "speckit-bos-flavor");
    expect(committedBos.sort(), "no stale extension skill is left behind").toEqual([...built].filter((s) => s.startsWith("speckit-bos-")).sort());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the flavor's core skills are upstream's commands, rendered for BOS", () => {
  for (const name of readdirSync(COMMANDS).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""))) {
    const skill = renderCommandSkill({ name, template: readFileSync(join(COMMANDS, `${name}.md`), "utf8"), version: "1.4.5" }, { script: "bos" });
    expect(readFileSync(join(FLAVOR, "skills", skill.id, "SKILL.md"), "utf8"), skill.id).toBe(skill.content);
  }
});
