// A unit carries its own workflow's graph (088 FR-001).
//
//   npm run test:unit -- tests/specs/phase-graph.test.ts
//
// Build Studio's header draws a unit's phases as a small graph: the edges
// workflowGraph derives, each phase's optional flag, and the file a phase
// writes so a click can open it. A unit is evaluated with ITS OWN descriptor
// (085: an OpenSpec change keeps the schema it was created under), but that
// descriptor was a local inside derivePhases — `stateLabels` came from the
// STORE's descriptor, and a graph built the same way would show a change the
// phases its schema does not have. Both now come from the descriptor the unit
// was evaluated with. Driven through listSpecifications, the path the
// /api/specs route takes.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { registerMethodSource, unregisterMethodSource } from "../../src/lib/specs/method/sources";
import { registerRepository } from "../../src/lib/specs/repositories";
import { listSpecifications } from "../../src/lib/specs/pipeline";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("phase-graph");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

/** An OpenSpec-shaped method (units in `changes/`) whose fixture names `pending` "Pending". */
async function install(): Promise<void> {
  const pack = writeMethodPack(env.dir, { packId: "fx", storeRoot: "openspec", projectRuntime: true });
  const file = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  d.projectRuntime = { ...d.projectRuntime, dir: "openspec", marker: "config.yaml" };
  d.sections = [{ rel: "changes", kind: "active", leafMarker: "spec.md", numbering: "none" }];
  writeFileSync(file, JSON.stringify(d, null, 2));
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
}

/** A change's own schema: an optional Research phase gated on Specify, writing research.md, and its own state names. */
const withResearch = (base: MethodDescriptor): MethodDescriptor => ({
  ...base,
  stateLabels: { ...base.stateLabels, pending: "Available" },
  artifacts: [...base.artifacts, { id: "research.md", generates: "research" }],
  phases: [
    ...base.phases,
    { id: "research", label: "Research", optional: true, requires: ["specify"], rules: [{ when: { kind: "exists", file: { rel: "research.md" } }, then: "done" }] },
  ],
});

async function repository(changes: Record<string, { meta?: string; files?: string[] }>): Promise<void> {
  registerMethodSource("fx", {
    check: async () => ({ latest: "0" }),
    stage: async () => ({}),
    descriptorFor: async ({ base, unit }) => {
      const meta = (await unit?.read(".openspec.yaml")) ?? "";
      if (meta.includes("schema: bad")) throw new Error('OpenSpec\'s schema "bad" is in none of the places OpenSpec looks.');
      return meta.includes("schema: with-research") ? withResearch(base) : base;
    },
  });
  const repo = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "fx" });
  writeFileSync(join(repo.repoRoot, "openspec", "config.yaml"), "schema: spec-driven\n");
  for (const [name, { meta, files = [] }] of Object.entries(changes)) {
    const dir = join(repo.repoRoot, "openspec", "changes", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spec.md"), `# ${name}\n`);
    for (const f of files) writeFileSync(join(dir, f), `# ${f}\n`);
    if (meta !== undefined) writeFileSync(join(dir, ".openspec.yaml"), meta);
  }
  const git = (args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo.repoRoot });
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "changes"]);
}

async function units() {
  const all = await listSpecifications();
  return (n: string) => {
    const s = all.find((u) => u.path === `shop/changes/${n}`);
    expect(s, `shop/changes/${n} among ${all.map((u) => u.path).join(", ")}`).toBeDefined();
    return s!;
  };
}

test("a unit's graph is its own workflow's: its edges, optional phases, and the file each phase wrote", async () => {
  await install();
  await repository({ plain: {}, researched: { meta: "schema: with-research\n" }, studied: { meta: "schema: with-research\n", files: ["research.md"] } });
  const by = await units();

  expect(by("plain").graph).toEqual({ edges: [], phases: { specify: { optional: false, artifact: "shop/changes/plain/spec.md" } } });

  const researched = by("researched").graph;
  expect(researched.edges).toContainEqual({ from: "specify", to: "research", kind: "gate" });
  expect(researched.phases.specify).toEqual({ optional: false, artifact: "shop/changes/researched/spec.md" });
  // research.md is not written yet: nothing to open.
  expect(researched.phases.research).toEqual({ optional: true });

  expect(by("studied").graph.phases.research).toEqual({ optional: true, artifact: "shop/changes/studied/research.md" });
});

test("a unit's state names are its own workflow's, not its store's", async () => {
  await install();
  await repository({ plain: {}, researched: { meta: "schema: with-research\n" } });
  const by = await units();
  expect(by("plain").stateLabels.pending).toBe("Pending");
  expect(by("researched").stateLabels.pending).toBe("Available");
});

test("a unit whose workflow cannot be resolved carries an empty graph beside its error", async () => {
  await install();
  await repository({ broken: { meta: "schema: bad\n" } });
  const broken = (await units())("broken");
  expect(broken.phasesError).toMatch(/"bad"/);
  expect(broken.graph).toEqual({ edges: [], phases: {} });
  expect(broken.stateLabels.pending, "the store's, as it has no workflow of its own").toBe("Pending");
});
