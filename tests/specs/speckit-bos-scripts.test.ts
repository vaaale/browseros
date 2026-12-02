// `speckit_script`: upstream's scripts, answered in BOS's homes (091 T004, SC-002).
//
//   npm run test:unit -- tests/specs/speckit-bos-scripts.test.ts
//
// spec-kit · BOS runs upstream's own commands, and each says to run one of
// upstream's scripts and parse its JSON. Those scripts hard-code
// `<repo>/specs/<feature>/` and `.specify/`, which none of BOS's homes have
// (user-specs Projects, the read-only system store, an app's own spec store) —
// so the flavor renders `{SCRIPT}` as the `speckit_script` tool, which must
// answer what the script would.
//
// The oracle is upstream itself: its v1.4.5 scripts (the fixture's runtime) run
// on a scratch repository holding the same files as a BOS unit, and the tool's
// answer must equal the script's once the script's paths are re-expressed as
// the paths the agent's tools read.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { runSpeckitScript } from "../../src/lib/specs/method/speckit/bos-scripts";
import { ensureWorktree } from "../../src/os/fs/git-fs";
import { branchCopy } from "./_branch-copy";
import type { ToolContext } from "../../src/lib/assistant/tools";

const RUNTIME = join(__dirname, "..", "fixtures", "speckit-1.4.5", "claude-runtime");
const BRANCH = { branch: "bos/testfixture-speckit-script" };
const UNIT = "user-specs/apps/001-search";
const UNIT_DIR = "/Specs/user-specs/apps/001-search";

let env: ReturnType<typeof useTestDataDir>;
let oracle: string;
test.beforeEach(async () => {
  env = useTestDataDir("speckit-bos-scripts");
  __resetMethodsForTest();
  await ensureBuiltinMethod();
  await ensureStores();
  oracle = mkdtempSync(join(tmpdir(), "speckit-oracle-"));
  cpSync(RUNTIME, join(oracle, ".specify"), { recursive: true });
  writeFileSync(join(oracle, ".specify", "feature.json"), JSON.stringify({ feature_directory: "specs/001-search" }));
  const base = join(specsRoot(), "user-specs");
  mkdirSync(join(base, "apps"), { recursive: true });
  writeFileSync(join(base, "apps", "project.json"), JSON.stringify({ label: "Apps" }));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: base });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture: the Apps project"], { cwd: base });
  // BRANCH's copy of the store, cut from that base: where a script run on
  // BRANCH reads and writes (no Supervisor: branch-route.ts).
  await ensureWorktree(base, branchCopy(BRANCH.branch), BRANCH.branch);
});

/** The unit on BRANCH. */
const onBranch = (...rel: string[]) => join(branchCopy(BRANCH.branch), "apps", "001-search", ...rel);
test.afterEach(async () => {
  rmSync(oracle, { recursive: true, force: true });
  __resetMethodsForTest();
  await env.cleanup();
});

/** The same file in the BOS unit — on base and on BRANCH — and in the
 *  oracle's feature. */
function put(rel: string, content: string): void {
  for (const dir of [join(specsRoot(), "user-specs", "apps", "001-search"), onBranch(), join(oracle, "specs", "001-search")]) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
}

/** Upstream's answer: its JSON, or its error, with its paths re-expressed as BOS's. */
function upstream(script: string, args: string[]): { json?: unknown; error?: string } {
  const toBos = (s: string) =>
    s
      .replaceAll(join(oracle, "specs", "001-search"), UNIT_DIR)
      .replaceAll(join(oracle, ".specify", "templates"), "/Methods/spec-kit-bos/templates/templates")
      .replaceAll(oracle, "/Specs/user-specs");
  try {
    const out = execFileSync("bash", [join(oracle, ".specify", "scripts", "bash", `${script}.sh`), ...args], { cwd: oracle, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { json: JSON.parse(toBos(out)) };
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    if (e.status !== 1) throw err;
    return { error: toBos(String(e.stderr)).trim() };
  }
}

async function bos(script: string, args: string, feature = UNIT): Promise<{ json?: unknown; error?: string }> {
  try {
    return { json: JSON.parse(await runSpeckitScript({ script, args, feature }, BRANCH)) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

const SCENARIOS: Array<[string, string]> = [
  ["check-prerequisites", "--json --paths-only"],
  ["check-prerequisites", "--json"],
  ["check-prerequisites", "--json --require-tasks --include-tasks"],
  ["check-prerequisites", "--json --template checklist-template"],
  ["setup-tasks", "--json"],
  ["resolve-template", "plan-template --json"],
];

test("before a plan: each script answers, or refuses, as upstream's does", async () => {
  put("spec.md", "# Search\n");
  for (const [script, args] of SCENARIOS) {
    expect(await bos(script, args), `${script} ${args}`).toEqual(upstream(script, args.split(" ")));
  }
});

test("setup-plan copies the plan template once, and then every script answers as upstream's does", async () => {
  put("spec.md", "# Search\n");
  expect(await bos("setup-plan", "--json")).toEqual(upstream("setup-plan", ["--json"]));
  const plan = readFileSync(onBranch("plan.md"), "utf8");
  expect(plan).toBe(readFileSync(join(oracle, "specs", "001-search", "plan.md"), "utf8"));
  // A second run leaves the plan as it is, as upstream's does.
  writeFileSync(onBranch("plan.md"), "# My plan\n");
  await bos("setup-plan", "--json");
  expect(readFileSync(onBranch("plan.md"), "utf8")).toBe("# My plan\n");
  writeFileSync(join(oracle, "specs", "001-search", "plan.md"), "# My plan\n");

  put("research.md", "r\n");
  put("contracts/api.md", "c\n");
  put("tasks.md", "- [ ] T001\n");
  for (const [script, args] of SCENARIOS) {
    expect(await bos(script, args), `${script} ${args}`).toEqual(upstream(script, args.split(" ")));
  }
});

test("the spec template is BOS's preset, as upstream would resolve it with the preset installed", async () => {
  put("spec.md", "# Search\n");
  const out = JSON.parse(await runSpeckitScript({ script: "resolve-template", args: "spec-template --json", feature: UNIT }, BRANCH));
  expect(out.TEMPLATE_NAME).toBe("spec-template");
  expect(out.TEMPLATE_CONTENT).toContain("**App Target**");
});

test("resolve-template needs no feature: speckit-specify resolves the spec template before the feature exists", async () => {
  for (const feature of [undefined, "user-specs/apps", "user-specs"]) {
    const out = JSON.parse(await runSpeckitScript({ script: "resolve-template", args: "spec-template --json", feature }, BRANCH));
    expect(out.TEMPLATE_CONTENT, String(feature)).toContain("**App Target**");
  }
});

test("an app's spec store is a feature too: its paths are the app_spec_* tools' paths", async () => {
  const root = makeMarketplace(env.dir, "own");
  const item = join(root, "items", "widget");
  mkdirSync(join(item, "spec"), { recursive: true });
  writeFileSync(join(item, "spec", "spec.md"), "# Widget\n");
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", "widget"));
  const out = JSON.parse(await runSpeckitScript({ script: "check-prerequisites", args: "--json --paths-only", feature: "item-widget" }, BRANCH));
  expect(out).toEqual({
    REPO_ROOT: "item-widget",
    BRANCH: "widget",
    FEATURE_DIR: "item-widget",
    FEATURE_SPEC: "item-widget/spec.md",
    IMPL_PLAN: "item-widget/plan.md",
    TASKS: "item-widget/tasks.md",
  });
  await runSpeckitScript({ script: "setup-plan", args: "--json", feature: "item-widget" }, BRANCH);
  expect(existsSync(join(item, "spec", "plan.md")), "the plan lands in the app's own spec folder").toBe(true);
});

// 092: an app of spec-kit · BOS is a project of numbered features; each is a
// feature to the scripts, addressed as the app_spec_* tools address it.
test("an app's feature is item-<id>/<NNN-slug>; the app alone names its features", async () => {
  const root = makeMarketplace(env.dir, "own");
  const item = join(root, "items", "blocks");
  mkdirSync(join(item, "specs", "001-board"), { recursive: true });
  writeFileSync(join(item, "specs", "spec-store.json"), JSON.stringify({ workflow: "spec-kit-bos" }));
  writeFileSync(join(item, "specs", "001-board", "spec.md"), "# Board\n");
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", "blocks"));
  const out = JSON.parse(await runSpeckitScript({ script: "check-prerequisites", args: "--json --paths-only", feature: "item-blocks/001-board" }, BRANCH));
  expect(out).toEqual({
    REPO_ROOT: "item-blocks",
    BRANCH: "001-board",
    FEATURE_DIR: "item-blocks/001-board",
    FEATURE_SPEC: "item-blocks/001-board/spec.md",
    IMPL_PLAN: "item-blocks/001-board/plan.md",
    TASKS: "item-blocks/001-board/tasks.md",
  });
  await runSpeckitScript({ script: "setup-plan", args: "--json", feature: "/Specs/item-blocks/001-board" }, BRANCH);
  expect(existsSync(join(item, "specs", "001-board", "plan.md")), "the plan lands in the feature's folder").toBe(true);
  await expect(runSpeckitScript({ script: "setup-plan", args: "--json", feature: "item-blocks" }, BRANCH)).rejects.toThrow(/item-blocks\/001-board/);
  await expect(runSpeckitScript({ script: "setup-plan", args: "--json", feature: "item-blocks/009-nope" }, BRANCH)).rejects.toThrow(/001-board/);
});

test("a feature that does not exist is refused, naming the ones that do", async () => {
  put("spec.md", "# Search\n");
  await expect(runSpeckitScript({ script: "setup-plan", args: "--json", feature: "user-specs/apps/002-nope" }, BRANCH)).rejects.toThrow(/001-search/);
  await expect(runSpeckitScript({ script: "setup-plan", args: "--json" }, BRANCH)).rejects.toThrow(/feature/);
  await expect(runSpeckitScript({ script: "create-new-feature", args: "--json", feature: UNIT }, BRANCH)).rejects.toThrow(/check-prerequisites, setup-plan, setup-tasks, resolve-template/);
});

test("through the tool: reads answer with no branch; the plan copy is the store's write gate's to refuse", async () => {
  put("spec.md", "# Search\n");
  const { speckitTools } = await import("../../src/lib/assistant/tools/server/speckit");
  const ctx = { signal: new AbortController().signal, conversationId: "speckit-script-tool", agentId: "t", runId: "r", onEvent: () => undefined, elicit: async () => "", delegationDepth: 0 } as ToolContext;
  const tool = speckitTools().speckit_script;
  const paths = JSON.parse(String(await tool.execute!({ script: "check-prerequisites", args: "--json --paths-only", feature: `/Specs/${UNIT}` }, ctx)));
  expect(paths.FEATURE_DIR).toBe(UNIT_DIR);
  expect(String(await tool.execute!({ script: "setup-plan", args: "--json", feature: UNIT }, ctx))).toMatch(/feature branch/i);
  expect(existsSync(join(specsRoot(), "user-specs", "apps", "001-search", "plan.md"))).toBe(false);
  expect(existsSync(onBranch("plan.md"))).toBe(false);
});
