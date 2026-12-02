// The skill WRITE surface, through the tools an agent actually calls.
//
// The read path was complete — skill_list / skill_load / skill_read_file reach
// every bundled file of a skill — while the write path stopped at the SKILL.md
// body: skill_save writes {name, description, content, whenToUse} and
// skill_patch called `patchSkill(id, find, replace)` with no `file`, dropping
// the 4th parameter the store had carried since self-heal case 0062. So an
// agent could READ `references/design.md`, could not CREATE one, and could not
// aim a find/replace at it either.
//
// These tests drive the TOOLS (skillsTools()), not the store helpers directly —
// the two defects above both lived in the tool layer's call into a store that
// was already correct, and a test calling `upsertSkillFile`/`patchSkill`
// straight would have passed against both.
//
//   npm run test:unit -- tests/agent/skill-write-file.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { skillsTools } from "../../src/lib/assistant/tools/server/skills";
import { CAPABILITIES } from "../../src/lib/agent/capabilities-registry";
import type { ToolContext } from "../../src/lib/assistant/tools";

const SKILL_ID = "demo-write-skill";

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

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = skillsTools()[name];
  // Thrown, not expect()'d: `execute` is optional on AssistantTool, and the
  // absence of the whole tool is exactly what the first red run reported.
  if (!tool?.execute) throw new Error(`${name} is not a registered server tool`);
  return String(await tool.execute(input, fakeCtx()));
}

/** Seed a skill directory the way a skill really lays one out: a SKILL.md body
 *  plus bundled files addressed by relative path across all three asset
 *  arrays — `references/` and `scripts/` (bare names) and everything else
 *  (full relative paths, e.g. `assets/tpl.md`). */
function seedSkill(dataRoot: string, body: string, subFiles: Record<string, string>): (rel: string) => string {
  const skillDir = join(dataRoot, "skills", SKILL_ID);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: a skill with bundled files\n---\n\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(subFiles)) {
    const abs = join(skillDir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return (rel: string) => join(skillDir, rel);
}

/** The SKILL.md body without its frontmatter: every save re-serializes the
 *  frontmatter, so byte-identity of the whole file would pin that round-trip
 *  rather than "the body was not touched". */
function bodyOf(skillMd: string): string {
  return skillMd.split(/^---$/m).slice(2).join("---");
}

const SIBLINGS = {
  "references/design.md": "## Design\n\nThe original design note.\n",
  "references/other.md": "A sibling reference.\n",
  "scripts/run.sh": "#!/bin/sh\necho hi\n",
  "assets/tpl.md": "# Template\n",
};

/** Every bundled file except `except` is byte-identical to what was seeded. */
function siblingsIntact(sub: (rel: string) => string, except: string): void {
  for (const [rel, content] of Object.entries(SIBLINGS)) {
    if (rel === except) continue;
    expect(readFileSync(sub(rel), "utf8"), `${rel} survived the write`).toBe(content);
  }
}

test("skill_write_file CREATES a bundled reference that did not exist", async () => {
  const { dir, cleanup } = useTestDataDir("skill-write-file-create");
  try {
    const sub = seedSkill(dir, "Read references/design.md before starting.", SIBLINGS);
    const bodyBefore = bodyOf(readFileSync(sub("SKILL.md"), "utf8"));

    const out = await call("skill_write_file", {
      skill: SKILL_ID,
      path: "references/testing.md",
      content: "# Testing\n\nRun the suite first.\n",
    });
    expect(out).not.toMatch(/^Error/);

    expect(readFileSync(sub("references/testing.md"), "utf8")).toBe("# Testing\n\nRun the suite first.\n");
    // The read path sees it immediately — the same relative path it was written at.
    expect(await call("skill_read_file", { skill: SKILL_ID, path: "references/testing.md" })).toContain("Run the suite first.");
    siblingsIntact(sub, "");
    expect(bodyOf(readFileSync(sub("SKILL.md"), "utf8"))).toBe(bodyBefore);
  } finally {
    await cleanup();
  }
});

test("skill_write_file creates a file OUTSIDE scripts//references/, carried by relative path", async () => {
  const { dir, cleanup } = useTestDataDir("skill-write-file-nested");
  try {
    const sub = seedSkill(dir, "A body.", SIBLINGS);

    expect(await call("skill_write_file", { skill: SKILL_ID, path: "assets/checklist.md", content: "- [ ] one\n" })).not.toMatch(/^Error/);

    expect(readFileSync(sub("assets/checklist.md"), "utf8")).toBe("- [ ] one\n");
    // The pre-existing `files`-array sibling is NOT dropped by the round-trip —
    // writeSkillFiles removes anything the array no longer carries.
    siblingsIntact(sub, "");
  } finally {
    await cleanup();
  }
});

test("skill_write_file REPLACES an existing reference, leaving every sibling intact", async () => {
  const { dir, cleanup } = useTestDataDir("skill-write-file-replace");
  try {
    const sub = seedSkill(dir, "Read references/design.md before starting.", SIBLINGS);
    const bodyBefore = bodyOf(readFileSync(sub("SKILL.md"), "utf8"));

    expect(
      await call("skill_write_file", { skill: SKILL_ID, path: "references/design.md", content: "## Design\n\nThe corrected design note.\n" }),
    ).not.toMatch(/^Error/);

    expect(readFileSync(sub("references/design.md"), "utf8")).toBe("## Design\n\nThe corrected design note.\n");
    expect(readFileSync(sub("references/design.md"), "utf8")).not.toContain("original");
    siblingsIntact(sub, "references/design.md");
    expect(bodyOf(readFileSync(sub("SKILL.md"), "utf8"))).toBe(bodyBefore);
  } finally {
    await cleanup();
  }
});

test("skill_write_file refuses a READ-ONLY (item-installed) skill in-band and writes nothing", async () => {
  const { dir, cleanup } = useTestDataDir("skill-write-file-readonly");
  try {
    // The 035 shape: data/skills/<id> is a relative symlink into the installed
    // item's own source, which a write must never reach.
    const itemSkill = join(dir, "system", "ro-item", "skills", SKILL_ID);
    mkdirSync(join(itemSkill, "references"), { recursive: true });
    writeFileSync(join(itemSkill, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: installed\n---\n\nBody.\n`, "utf8");
    writeFileSync(join(itemSkill, "references", "design.md"), "Item-owned.\n", "utf8");
    mkdirSync(join(dir, "skills"), { recursive: true });
    symlinkSync(join("..", "system", "ro-item", "skills", SKILL_ID), join(dir, "skills", SKILL_ID));

    const created = await call("skill_write_file", { skill: SKILL_ID, path: "references/new.md", content: "nope" });
    expect(created).toMatch(/^Error/);
    expect(created).toContain("read-only");
    expect(created, "the recovery path is in-band").toContain("duplicate the skill under a new name");

    const replaced = await call("skill_write_file", { skill: SKILL_ID, path: "references/design.md", content: "nope" });
    expect(replaced).toMatch(/^Error/);

    // Nothing reached the item's source.
    expect(readFileSync(join(itemSkill, "references", "design.md"), "utf8")).toBe("Item-owned.\n");
    expect(() => readFileSync(join(itemSkill, "references", "new.md"), "utf8")).toThrow();
  } finally {
    await cleanup();
  }
});

test("skill_write_file refuses a path that leaves the skill directory, and SKILL.md itself", async () => {
  const { dir, cleanup } = useTestDataDir("skill-write-file-jail");
  try {
    const sub = seedSkill(dir, "A body.", SIBLINGS);
    const outside = join(dir, "skills", "escaped.md");

    const escaped = await call("skill_write_file", { skill: SKILL_ID, path: "../escaped.md", content: "nope" });
    expect(escaped).toMatch(/^Error/);
    expect(() => readFileSync(outside, "utf8"), "nothing was written outside the skill").toThrow();

    // SKILL.md is the skill's instructions, not a bundled file — writing it raw
    // here would lay a second frontmatter block over the serialized one.
    const body = await call("skill_write_file", { skill: SKILL_ID, path: "SKILL.md", content: "nope" });
    expect(body).toMatch(/^Error/);
    expect(body).toContain("skill_patch");
    expect(readFileSync(sub("SKILL.md"), "utf8")).toContain("A body.");

    // A nested path under the FLAT scripts/ dir is named as such, not flattened
    // onto some other file.
    const nested = await call("skill_write_file", { skill: SKILL_ID, path: "scripts/sub/run.sh", content: "nope" });
    expect(nested).toMatch(/^Error/);
    expect(nested).toContain("scripts/");
    siblingsIntact(sub, "");
  } finally {
    await cleanup();
  }
});

test("skill_patch with `file` aims the find/replace at the NAMED sub-file", async () => {
  const { dir, cleanup } = useTestDataDir("skill-patch-file-arg");
  try {
    const sub = seedSkill(dir, "A body that also says: The original design note.", SIBLINGS);

    const out = await call("skill_patch", {
      skill: SKILL_ID,
      file: "references/design.md",
      find: "The original design note.",
      replace: "The corrected design note.",
    });
    expect(out, "the `file` argument reached patchSkill — without it the body wins and this edits SKILL.md").not.toMatch(/^Error/);

    expect(readFileSync(sub("references/design.md"), "utf8")).toContain("The corrected design note.");
    // The body carries the same anchor and must be untouched: an unforwarded
    // `file` would have patched it instead, silently.
    expect(readFileSync(sub("SKILL.md"), "utf8")).toContain("The original design note.");
    siblingsIntact(sub, "references/design.md");
  } finally {
    await cleanup();
  }
});

test("skill_patch WITHOUT `file` still patches the SKILL.md body", async () => {
  const { dir, cleanup } = useTestDataDir("skill-patch-body");
  try {
    const sub = seedSkill(dir, 'Always call file_read({path:"~/docs/x"}).', SIBLINGS);

    expect(
      await call("skill_patch", { skill: SKILL_ID, find: '{path:"~/docs/x"}', replace: '{path:"/Documents/x"}' }),
    ).not.toMatch(/^Error/);

    expect(readFileSync(sub("SKILL.md"), "utf8")).toContain('{path:"/Documents/x"}');
    siblingsIntact(sub, "");
  } finally {
    await cleanup();
  }
});

test("both write tools are discoverable capabilities in BOTH contexts", () => {
  // 041 shape: a tool absent from CAPABILITIES is granted, instructed, and
  // unreachable — filterAllowed drops it and find_tools cannot surface it. A
  // delegated sub-agent doing the writing is the point, so neither may be
  // main-chat-only ("action").
  for (const id of ["skill_write_file", "skill_patch"]) {
    const cap = CAPABILITIES.find((c) => c.id === id);
    expect(cap, `${id} has a capability entry`).toBeTruthy();
    expect(cap?.context, `${id} is available to sub-agents too`).toBe("both");
    expect(cap?.group).toBe("skills");
  }
});

// Registering a capability makes a tool GRANTABLE, not granted: `isToolOffered`
// (src/lib/assistant/tools.ts) denies a server tool by default and asks the
// agent's own allowlist for it. So the test above — both tools are in
// CAPABILITIES — is satisfied by a tool NO agent can call, which is the state
// this one closes. The policy is that skill-writing capability tracks
// skill-writing capability: an agent trusted to rewrite a skill's instructions
// with skill_save is trusted to write its bundled files, and an agent that is
// not holds neither. Asserted in both directions, because the failure mode in
// each is silent — a missing grant makes the tool invisible to an agent whose
// prompt tells it to use one, and a stray grant hands skill-writing to an
// agent nobody decided should have it.

/** The `tools:` allowlist of one seeded AGENT.md — the inline YAML list the
 *  seeds use. Deliberately NOT `deferredTools:`: deferral hides a granted tool
 *  until it is revealed, so it is a context-economy choice, not a grant. */
function seedAllowlist(agentMd: string): string[] {
  const fm = agentMd.split(/^---$/m)[1] ?? "";
  const inline = fm.match(/^tools:\s*\[([^\]]*)\]/m);
  if (!inline) return [];
  return inline[1].split(",").map((s) => s.trim()).filter(Boolean);
}

const SKILL_WRITE_TOOLS = ["skill_write_file", "skill_patch"];

test("every seeded agent granted skill_save is granted both skill WRITE tools — and no other agent is", () => {
  const files = execFileSync("git", ["ls-files", "seed"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith("/AGENT.md"));
  expect(files.length, "found no seeded agents — the scan is broken").toBeGreaterThan(0);

  const savers: string[] = [];
  const missing: string[] = [];
  const stray: string[] = [];
  for (const file of files) {
    const granted = new Set(seedAllowlist(readFileSync(file, "utf8")));
    const holds = SKILL_WRITE_TOOLS.filter((t) => granted.has(t));
    if (granted.has("skill_save")) {
      savers.push(file);
      for (const t of SKILL_WRITE_TOOLS) if (!granted.has(t)) missing.push(`${file} → ${t}`);
    } else {
      for (const t of holds) stray.push(`${file} → ${t}`);
    }
  }

  expect(savers.length, "no seeded agent holds skill_save — the grant would be a no-op").toBeGreaterThan(0);
  expect(missing, "holds skill_save but not the write tools ⇒ isToolOffered denies them").toEqual([]);
  expect(stray, "holds a skill WRITE tool without skill_save — the grant was widened past the policy").toEqual([]);
});
