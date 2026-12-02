// Inside a method's workflow, and its people (077).
//
//   npm run test:unit -- tests/specs/method-inside.test.ts
//
// The shape is the pack's (`MethodSource.topology` / `people`); BOS resolves
// WHOSE values to show — a fork reads its base pack, and a chosen project must
// be one the method governs WITH its runtime installed (its overrides live in
// that runtime's `custom/`) — and checks what item code answered before a
// panel draws it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod, registerMethod, methodPackRoot } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import type { MethodTopology } from "../../src/lib/specs/method/types";
import { checkTopology, getMethodTopology, MethodInsideError } from "../../src/lib/specs/method/inside";
import { installProjectRuntime } from "../../src/lib/specs/method/project-runtime";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";

/** 079: user-specs keeps one runtime per Project, written on a feature branch. */
const BRANCH = "bos/testfixture-method-home";
const APP = { store: "user-specs", project: "app" };
import { GET as getTopologyRoute } from "../../src/app/api/methods/topology/route";
import { GET as getPeopleRoute } from "../../src/app/api/methods/people/route";
import { branchCopy } from "./_branch-copy";
import { stubConversationBranch, type ConversationBranchStub } from "./_conversation-branch";

let env: ReturnType<typeof useTestDataDir>;
const CONV = "conv-testfixture-methods";
let conv: ConversationBranchStub;

test.beforeEach(() => {
  env = useTestDataDir("method-inside");
  // Route requests name the CONVERSATION; the routes read its branch (005 FR-012).
  conv = stubConversationBranch(CONV);
  conv.set(BRANCH);
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  conv.restore();
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function install() {
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }], projectRuntime: true });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  return pack;
}

async function bindUserSpecs(): Promise<string> {
  await ensureStores();
  // The Project and its binding, laid onto BASE by hand (a fixture commit — no
  // bind-time install): BRANCH is cut from base by its first write, so the
  // Project and binding are on both. The Project's copy on BRANCH (no
  // Supervisor: a worktree of the store on the branch) is where an install on
  // BRANCH lands.
  const base = join(specsRoot(), "user-specs");
  mkdirSync(join(base, "app"), { recursive: true });
  writeFileSync(join(base, "app", "project.json"), JSON.stringify({ label: "App" }) + "\n");
  const manifest = join(base, "spec-store.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), method: "fx" }, null, 2));
  execFileSync("git", ["add", "-A"], { cwd: base });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture: App, bound to fx"], { cwd: base });
  return join(branchCopy(BRANCH), "app");
}

const BUILD: MethodTopology = {
  skill: "build",
  label: "Build",
  steps: [
    { id: "plan", label: "Plan", gates: ["approve"], spawns: [] },
    {
      id: "review",
      label: "Review",
      gates: [],
      sets: [{ key: "workflow.review_layers" }],
      spawns: [{ id: "hunter", label: "Hunter", together: true, point: { key: "workflow.review_layers", entry: "hunter" } }],
    },
  ],
  routes: [{ from: "review", to: "plan", label: "intent gap" }],
  settings: [{ key: "workflow.persistent_facts", kind: "list", value: [] }],
};

interface Seen { skill?: string; projectRoot?: string; runtimeDir?: string; roots?: string[] }

function source(seen: Seen, answer: unknown = BUILD): MethodSource {
  return {
    check: async () => ({ latest: "1" }),
    stage: async () => ({}),
    topology: async ({ roots, skill, projectRoot, runtimeDir }) => {
      Object.assign(seen, { roots, skill, projectRoot, runtimeDir });
      return skill === "build" ? (answer as MethodTopology) : null;
    },
    people: async ({ projectRoot, runtimeDir }) => {
      Object.assign(seen, { projectRoot, runtimeDir });
      return { people: [{ skill: "pm", name: "John", principles: [], menu: [{ code: "PRD", description: "a PRD", skill: "build" }] }] };
    },
  };
}

const topo = (q: string) => getTopologyRoute(new NextRequest(`http://bos.test/api/methods/topology?${q}`));
const ppl = (q: string) => getPeopleRoute(new NextRequest(`http://bos.test/api/methods/people?${q}`));

test("the topology route answers the pack's own view of a workflow — shipped values when no project is chosen", async () => {
  await install();
  const seen: Seen = {};
  registerMethodSource("fx", source(seen));
  const res = await topo("pack=fx&skill=build");
  expect(res.status).toBe(200);
  const { topology } = (await res.json()) as { topology: MethodTopology };
  expect(topology.steps.map((s) => s.id)).toEqual(["plan", "review"]);
  expect(seen.roots).toEqual([methodPackRoot("fx")]);
  expect(seen.projectRoot).toBeUndefined();
  expect(seen.runtimeDir).toBeUndefined();
});

test("with a project whose runtime is installed, the source gets that project's runtime directory", async () => {
  await install();
  const repo = await bindUserSpecs();
  await installProjectRuntime(APP, BRANCH);
  const seen: Seen = {};
  registerMethodSource("fx", source(seen));
  expect((await topo(`pack=fx&skill=build&store=user-specs&project=app&conversationId=${CONV}`)).status).toBe(200);
  expect(seen.projectRoot).toBe(repo);
  expect(seen.runtimeDir).toBe(join(repo, "_fx"));
  expect((await ppl(`pack=fx&store=user-specs&project=app&conversationId=${CONV}`)).status).toBe(200);
  expect(seen.runtimeDir).toBe(join(repo, "_fx"));
});

test("a project without the runtime, or one the method does not govern, is refused by name", async () => {
  await install();
  registerMethodSource("fx", source({}));
  const notBound = await topo(`pack=fx&skill=build&store=user-specs&project=app&conversationId=${CONV}`);
  expect(notBound.status).toBe(400);
  expect(((await notBound.json()) as { error: string }).error).toContain("user-specs");
  await bindUserSpecs();
  const notInstalled = await topo(`pack=fx&skill=build&store=user-specs&project=app&conversationId=${CONV}`);
  expect(notInstalled.status).toBe(400);
  expect(((await notInstalled.json()) as { error: string }).error).toMatch(/runtime/i);
});

test("an unknown workflow is 404; a source without the view answers null; bad requests are 400", async () => {
  await install();
  expect(await (await topo("pack=fx&skill=build")).json()).toEqual({ topology: null });
  expect(await (await ppl("pack=fx")).json()).toEqual({ people: null });
  registerMethodSource("fx", source({}));
  expect((await topo("pack=fx&skill=nope")).status).toBe(404);
  expect((await topo("pack=fx")).status).toBe(400);
  expect((await topo("skill=build")).status).toBe(400);
  expect((await topo("pack=nope&skill=build")).status).toBe(404);
});

test("a fork's view is its base pack's", async () => {
  await install();
  const seen: Seen = {};
  registerMethodSource("fx", source(seen));
  registerMethod({ ...getMethod("fx")!, id: "fx-mine", label: "Mine" }, methodPackRoot("fx"), "fx");
  expect((await getMethodTopology("fx-mine", "build"))?.label).toBe("Build");
  expect(seen.skill).toBe("build");
});

test("a topology BOS cannot draw is an error naming the pack; a route to an unknown step is dropped and named", async () => {
  expect(() => checkTopology("fx", { skill: "b", label: "B", steps: "x", routes: [], settings: [] })).toThrow(MethodInsideError);
  expect(() => checkTopology("fx", { ...BUILD, steps: [{ id: "a", label: "A", gates: [], spawns: [{ label: "no id" }] }] })).toThrow(/fx/);
  const checked = checkTopology("fx", { ...BUILD, routes: [...BUILD.routes, { from: "review", to: "ghost", label: "?" }] });
  expect(checked.routes).toEqual(BUILD.routes);
  expect(checked.stale).toEqual([expect.stringContaining('"ghost"')]);
  await install();
  registerMethodSource("fx", source({}, { ...BUILD, settings: "nope" }));
  const res = await topo("pack=fx&skill=build");
  expect(res.status).toBe(502);
  expect(((await res.json()) as { error: string }).error).toContain("fx");
});
