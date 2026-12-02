// A method's workflows that live in the project, and a unit's own workflow (085).
//
//   npm run test:unit -- tests/specs/method-home-workflows.test.ts
//
// OpenSpec's workflow is a SCHEMA in the repository: `openspec schema fork`
// copies one into `openspec/schemas/<name>/`, `config.yaml` selects it, and each
// change keeps the schema it was created under in its `.openspec.yaml`. BOS
// evaluated every change with the repository's schema, had no way to fork,
// select or edit one, and offered its own fork (051, `data/workflows/`), which
// OpenSpec's CLI never sees. A method's source now owns its home workflows;
// BOS gates the writes, confines them to the home's runtime and previews them.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import { registerRepository } from "../../src/lib/specs/repositories";
import { listSpecifications } from "../../src/lib/specs/pipeline";
import { forkWorkflow } from "../../src/lib/specs/method/user-workflows";
import { GET as listRoute, POST as changeRoute } from "../../src/app/api/methods/home-workflows/route";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { branchCopy } from "./_branch-copy";
import { stubConversationBranch, type ConversationBranchStub } from "./_conversation-branch";

/** A branch FOR the repository "shop" — a BrowserOS branch does not couple a
 *  registered project (branch-route.ts, the Supervisor's own rule). */
const BRANCH = "prj/testfixture-home-workflows";
let env: ReturnType<typeof useTestDataDir>;
const CONV = "conv-testfixture-methods";
let conv: ConversationBranchStub;
test.beforeEach(() => {
  env = useTestDataDir("method-home-workflows");
  // Route requests name the CONVERSATION; the routes read its branch (005 FR-012).
  conv = stubConversationBranch(CONV);
  conv.set(BRANCH);
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.beforeEach(async () => {
  await setBranchScope(BRANCH, { kind: "repository", repoId: "shop" });
});
test.afterEach(async () => {
  conv.restore();
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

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

/** A registered repository with OpenSpec's root installed, and changes. */
async function repository(changes: Record<string, string | undefined> = {}): Promise<string> {
  const repo = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "fx" });
  writeFileSync(join(repo.repoRoot, "openspec", "config.yaml"), "schema: spec-driven\n");
  for (const [name, meta] of Object.entries(changes)) {
    mkdirSync(join(repo.repoRoot, "openspec", "changes", name), { recursive: true });
    writeFileSync(join(repo.repoRoot, "openspec", "changes", name, "spec.md"), `# ${name}\n`);
    if (meta !== undefined) writeFileSync(join(repo.repoRoot, "openspec", "changes", name, ".openspec.yaml"), meta);
  }
  const git = (args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo.repoRoot });
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "changes"]);
  return repo.repoRoot;
}

const withResearch = (base: MethodDescriptor): MethodDescriptor => ({
  ...base,
  phases: [...base.phases, { id: "research", label: "Research", requires: ["specify"], rules: [{ when: { kind: "exists", file: { rel: "research.md" } }, then: "done" }] }],
});

type Seen = { files?: string[] };
function source(seen: Seen = {}, opts: { outside?: boolean } = {}): MethodSource {
  return {
    check: async () => ({ latest: "0" }),
    stage: async () => ({}),
    // The unit's own schema wins over the home's.
    descriptorFor: async ({ base, unit }) => {
      const meta = (await unit?.read(".openspec.yaml")) ?? "";
      if (meta.includes("schema: bad")) throw new Error('OpenSpec\'s schema "bad" is in none of the places OpenSpec looks.');
      return meta.includes("schema: with-research") ? withResearch(base) : base;
    },
    homeWorkflows: {
      label: "Schemas",
      list: async () => ({ workflows: [{ name: "spec-driven", where: "method", selected: true }] }),
      fork: async ({ runtimeDir, from, name, dryRun }) => {
        const file = opts.outside ? join(runtimeDir, "..", "escape.yaml") : join(runtimeDir, "schemas", name, "schema.yaml");
        if (!dryRun) {
          mkdirSync(join(runtimeDir, "schemas", name), { recursive: true });
          writeFileSync(file, `name: ${name}\n# from ${from}\n`);
        }
        seen.files = [file];
        return { files: [{ file, before: "", after: `name: ${name}\n# from ${from}\n` }] };
      },
      select: async ({ runtimeDir, name }) => ({ files: [{ file: join(runtimeDir, "config.yaml"), before: "schema: spec-driven\n", after: `schema: ${name}\n` }] }),
      edit: async () => {
        throw Object.assign(new Error('"spec-driven" is OpenSpec\'s own; fork it first.'), { name: "HomeWorkflowRefused" });
      },
    },
  };
}

const list = (q: string) => listRoute(new NextRequest(`http://bos.test/api/methods/home-workflows?${q}`));
const change = (body: unknown) =>
  changeRoute(new NextRequest("http://bos.test/api/methods/home-workflows", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

test("a change's own workflow decides its phases; one that cannot resolve says why, alone", async () => {
  await install();
  registerMethodSource("fx", source());
  await repository({ old: undefined, researched: "schema: with-research\n", broken: "schema: bad\n" });
  const all = await listSpecifications();
  const by = (n: string) => all.find((s) => s.path === `shop/changes/${n}`)!;
  expect(by("old").phases.map((p) => p.id)).toEqual(["specify"]);
  expect(by("researched").phases.map((p) => p.id)).toEqual(["specify", "research"]);
  expect(by("broken"), "still listed").toBeDefined();
  expect(by("broken").phases).toEqual([]);
  expect(by("broken").phasesError).toMatch(/"bad"/);
});

test("the home's workflows are listed with the method's own name for them", async () => {
  await install();
  registerMethodSource("fx", source());
  await repository();
  const r = await list("pack=fx&store=shop");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ label: "Schemas", workflows: [{ name: "spec-driven", where: "method", selected: true }] });
});

test("forking into a home is gated by the store, previewed, then written", async () => {
  await install();
  const seen: Seen = {};
  registerMethodSource("fx", source(seen));
  await repository();
  // The repository's copy on BRANCH (no Supervisor: a worktree of it), where
  // the fork is written.
  const repo = branchCopy(BRANCH);
  const noBranch = await change({ pack: "fx", store: "shop", action: { kind: "fork", from: "spec-driven", name: "mine" }, dryRun: true });
  expect(noBranch.status).toBe(400);
  expect((await noBranch.json()).error).toMatch(/branch/i);
  const preview = await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "fork", from: "spec-driven", name: "mine" }, dryRun: true });
  expect(preview.status).toBe(200);
  const body = await preview.json();
  expect(body.files).toEqual([{ file: join(repo, "openspec", "schemas", "mine", "schema.yaml"), before: "", after: "name: mine\n# from spec-driven\n" }]);
  const saved = await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "fork", from: "spec-driven", name: "mine" }, dryRun: false });
  expect(saved.status).toBe(200);
  expect(readFileSync(join(repo, "openspec", "schemas", "mine", "schema.yaml"), "utf8")).toBe("name: mine\n# from spec-driven\n");
});

test("what the method refuses is its answer; a write outside the home's runtime is malformed", async () => {
  await install();
  registerMethodSource("fx", source());
  await repository();
  const refused = await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "edit", name: "spec-driven", op: { op: "removePhase", id: "tasks" } }, dryRun: true });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toMatch(/fork it first/);
  unregisterMethodSource("fx");
  registerMethodSource("fx", source({}, { outside: true }));
  const escaped = await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "fork", from: "spec-driven", name: "x" }, dryRun: true });
  expect(escaped.status).toBe(502);
  expect((await escaped.json()).error).toMatch(/outside/);
});

test("a request BOS cannot read is refused before the method is asked", async () => {
  await install();
  registerMethodSource("fx", source());
  await repository();
  expect((await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "fork", from: "spec-driven" }, dryRun: true })).status).toBe(400);
  expect((await change({ pack: "fx", store: "shop", conversationId: CONV, action: { kind: "edit", name: "x", op: { op: "nope" } }, dryRun: true })).status).toBe(400);
});

test("BOS's own fork is refused for a method whose workflows live in the project", async () => {
  await install();
  registerMethodSource("fx", source());
  await expect(forkWorkflow("fx", "my-fx")).rejects.toThrow(/Schemas/);
});
