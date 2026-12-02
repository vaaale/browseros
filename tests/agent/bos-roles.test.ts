// BOS's design roles are BOS's, not one method's (089).
//
//   npm run test:unit -- tests/agent/bos-roles.test.ts
//
// The Architect, Architect Reviewer and UI Designer shipped inside the spec-kit
// pack, their prompts naming spec-kit's files, so OpenSpec and BMAD could not
// use them; BMAD grew BOS copies of its own. The Reviewer was read-only and
// answered in its reply, so nothing ever wrote `review.md` and spec-kit's
// `review` phase was pending for ever (D1). The Devil's Advocate needed a skill
// BOS did not ship (`grill-me`, D8) and listed tools that do not exist.
//
// Now: three role skills and three thin agents in core, each writing its
// artifact and replying with a receipt; whoever delegates names the
// requirements and the output path. Prompt text is what a model reads, which
// nothing at runtime can assert — so these assert every link BOS owns.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { parseFrontmatter, asList } from "../../src/lib/agent/subagents/markdown";
import { CAPABILITIES } from "../../src/lib/agent/capabilities-registry";
import { declaredServerTools } from "./_declared-tools";

const ROLES = [
  { agent: "architect", skill: "bos-architecture" },
  { agent: "architect-reviewer", skill: "bos-architecture-review" },
  { agent: "ui-designer", skill: "bos-ui-design" },
];

const agentFile = (id: string) => join("seed", "agents", id, "AGENT.md");
const skillFile = (id: string) => join("seed", "skills", id, "SKILL.md");
const meta = (file: string) => parseFrontmatter(readFileSync(file, "utf8")).meta;

test("the three role agents are BOS's own, each assigned its role skill", () => {
  for (const { agent, skill } of ROLES) {
    expect(existsSync(agentFile(agent)), `${agent} ships in seed/agents`).toBe(true);
    expect(existsSync(skillFile(skill)), `${skill} ships in seed/skills`).toBe(true);
    expect(asList(meta(agentFile(agent)).skills), `${agent} is permitted its skill`).toContain(skill);
  }
});

test("no role agent or role skill names a method's artifact — the delegator does", () => {
  // `mockup.html` is BOS's own convention, not a method's, and
  // ui-mockup-location.test.ts requires it wherever an HTML mockup is asked for.
  const METHOD_FILES = /\b(spec|plan|tasks|design|review|proposal|prd|constitution|epics|architecture)\.md\b|\.specify\/|openspec\/|_bmad\/|\/speckit|speckit\./i;
  const files = ROLES.flatMap(({ agent, skill }) => [agentFile(agent), skillFile(skill)]);
  const named = files.flatMap((f) => {
    const m = METHOD_FILES.exec(readFileSync(f, "utf8"));
    return m ? [`${f}: "${m[0]}"`] : [];
  });
  expect(named).toEqual([]);
});

test("each role replies with a receipt and writes its artifact where it is told", () => {
  for (const { agent, skill } of ROLES) {
    const text = readFileSync(agentFile(agent), "utf8") + readFileSync(skillFile(skill), "utf8");
    expect(text, `${agent}: the receipt`).toMatch(/Wrote:/);
    expect(text, `${agent}: the output path is the delegator's`).toMatch(/path you (are|were) given|the path the delegat/i);
  }
});

test("the Architect Reviewer can write its review file (D1)", () => {
  const tools = asList(meta(agentFile("architect-reviewer")).tools) ?? [];
  expect(tools).toContain("file_write");
  expect(tools, "an app's spec store is reached with app_spec_*").toContain("app_spec_write");
});

test("every tool a seeded agent lists is a real tool", () => {
  // The Devil's Advocate listed spec_list, spec_read … — tools that never
  // existed. tool-capability-coverage only checks DECLARED tools, so a name
  // that is declared nowhere passed every guard.
  const known = new Set([...CAPABILITIES.map((c) => c.id), ...declaredServerTools()]);
  // Tools a marketplace item's service provides once it is installed — real,
  // but declared in the item, not here. Named item by item, never by pattern
  // alone, so a typo in a core tool's name cannot hide behind one.
  const ITEM_TOOLS: Array<{ item: string; prefix: RegExp }> = [
    { item: "okf-knowledge-base", prefix: /^okf_/ },
    { item: "workflows", prefix: /^workflow_(create|read|modify|run|status|cancel|export|validate|list|delete|resume|event_types|run_delete|run_get|run_list)$/ },
  ];
  const fromItem = (t: string) => ITEM_TOOLS.some((i) => i.prefix.test(t));
  const files = execFileSync("git", ["ls-files", "seed/agents", "seed/method-packs"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith("/AGENT.md"));
  const unknown = files.flatMap((f) => {
    const m = meta(f);
    return [...(asList(m.tools) ?? []), ...(asList(m.deferredTools) ?? [])].filter((t) => !known.has(t) && !fromItem(t)).map((t) => `${f} → ${t}`);
  });
  expect(unknown).toEqual([]);
});

test("the Devil's Advocate and design-stress-test are gone, and nothing names them", () => {
  expect(existsSync("seed/method-packs/spec-kit/agents/devil-s-advocate")).toBe(false);
  expect(existsSync("seed/skills/design-stress-test")).toBe(false);
  const files = execFileSync("git", ["ls-files", "seed", "docs/dev", "docs/usage"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const naming = files.filter((f) => existsSync(f) && /devil-s-advocate|design-stress-test/.test(readFileSync(f, "utf8")));
  expect(naming).toEqual([]);
});

test("the spec-kit pack ships no agents and no critic role", () => {
  expect(existsSync("seed/method-packs/spec-kit/agents")).toBe(false);
  const d = JSON.parse(readFileSync("seed/method-packs/spec-kit/method.json", "utf8"));
  expect(d.agentsDir).toBeUndefined();
  expect(d.roles?.critic).toBeUndefined();
});

test("grill-me ships, with its licence and attribution, and the Build Studio agent may load it (D8)", () => {
  expect(existsSync(skillFile("grill-me"))).toBe(true);
  expect(readFileSync(join("seed", "skills", "grill-me", "LICENSE"), "utf8")).toMatch(/MIT License[\s\S]*Eric Andrade/);
  expect(asList(meta(agentFile("build-studio")).skills)).toContain("grill-me");
});

test("spec-kit · BOS's steps hand the roles their inputs and outputs (091: BOS's extension)", () => {
  const cmd = (n: string) => readFileSync(`seed/method-packs/spec-kit/flavors/bos/extensions/bos/commands/speckit.bos.${n}.md`, "utf8");
  const design = cmd("design");
  expect(design).toMatch(/agent: "architect"/);
  expect(design, "the design step names its output").toContain("design.md");
  expect(design, "and chains the review").toMatch(/speckit-bos-review|SPECKIT_COMMAND_BOS_REVIEW/);
  const review = cmd("review");
  expect(review).toMatch(/agent: "architect-reviewer"/);
  expect(review).toContain("review.md");
  const ui = cmd("ui-design");
  expect(ui).toMatch(/agent: "ui-designer"/);
  expect(ui).toContain("mockup.html");
  expect(ui, "the design system is the style guide").toContain("docs/dev/guides/style-guide.md");
  const adapter = readFileSync("seed/method-packs/spec-kit/flavors/bos/skills/speckit-bos-flavor/SKILL.md", "utf8");
  expect(adapter, "clarify's interview is grill-me").toMatch(/grill-me/);
});

test("no seeded file names spec-kit-driver (091 SC-004)", () => {
  const files = execFileSync("git", ["ls-files", "seed", "src", "docs/dev", "docs/usage", "AGENTS.md"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const naming = files.filter((f) => existsSync(f) && readFileSync(f, "utf8").includes("spec-kit-driver"));
  expect(naming).toEqual([]);
});
