// A method's Map: its workflows as the method itself describes them (076).
//
//   npm run test:unit -- tests/specs/method-map.test.ts
//
// Before 076 Build Studio drew a method as `phases[]` in one serial row — for
// BMAD a hand-written list of ten phases that BMAD itself says are "independent
// tools, not stages". The Map is the pack's (`MethodSource.map`), and BOS draws
// it with no method-specific code; what BOS checks is that item code handed it
// something drawable, and says what it could not place.
//
// Also here (FR-006): a fork's Setup and module selection. Before 076, Build
// Studio → Setup opened on a fork wrote the FORK's `modules.json`/`setup.json`,
// while its runs read the base pack's (`methodReleasePack`) — saving there
// changed nothing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync } from "node:fs";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod, registerMethod, methodPackRoot } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { registerMethodSource, unregisterMethodSource, type MethodSource, type MethodMap } from "../../src/lib/specs/method/sources";
import { checkMethodMap, getMethodMap, MethodMapError } from "../../src/lib/specs/method/map";
import { layoutMap } from "../../src/lib/specs/method/map-layout";
import { selectedModules, setModuleSelection } from "../../src/lib/specs/method/modules";
import { readSetupAnswers, saveSetup } from "../../src/lib/specs/method/setup";
import { GET as getMapRoute } from "../../src/app/api/methods/map/route";
import { GET as getModulesRoute } from "../../src/app/api/methods/modules/route";

let env: ReturnType<typeof useTestDataDir>;

test.beforeEach(() => {
  env = useTestDataDir("method-map");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function install() {
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }, { id: "m2" }] });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  return pack;
}

/** A user's fork of fx, registered the way user-workflows.ts registers one. */
function fork(): string {
  registerMethod({ ...getMethod("fx")!, id: "fx-mine", label: "Mine" }, methodPackRoot("fx"), "fx");
  return "fx-mine";
}

const MAP: MethodMap = {
  stages: [{ id: "plan", label: "Plan" }, { id: "ship", label: "Ship" }, { id: "anytime", label: "Anytime", anytime: true }],
  nodes: [
    { id: "brief", label: "Brief", stage: "plan", module: "m1" },
    { id: "prd", label: "PRD", stage: "plan", module: "m1", required: true, persona: { name: "John", skill: "pm" } },
    { id: "arch", label: "Architecture", stage: "plan", module: "m1" },
    { id: "build", label: "Build", stage: "ship", module: "m1" },
    { id: "help", label: "Help", stage: "anytime", module: "core" },
  ],
  edges: [
    { from: "brief", to: "prd", kind: "before" },
    { from: "prd", to: "arch", kind: "before" },
    { from: "arch", to: "build", kind: "next" },
  ],
  paths: [{ id: "feature", label: "One feature", nodes: ["build"] }],
};

function mapSource(seen: { roots?: string[]; selected?: string[] }, map: MethodMap = MAP): MethodSource {
  return {
    check: async () => ({ latest: "1" }),
    stage: async () => ({}),
    map: async ({ roots, selected }) => {
      seen.roots = roots;
      seen.selected = selected;
      return map;
    },
  };
}

const get = (url: string) => getMapRoute(new NextRequest(`http://bos.test${url}`));

test("the map route answers the pack's own map, built from its content roots and selected modules", async () => {
  const pack = await install();
  const seen: { roots?: string[]; selected?: string[] } = {};
  registerMethodSource("fx", mapSource(seen));
  const res = await get("/api/methods/map?pack=fx");
  expect(res.status).toBe(200);
  const { map } = (await res.json()) as { map: MethodMap };
  expect(map.nodes.map((n) => n.id)).toEqual(["brief", "prd", "arch", "build", "help"]);
  expect(map.problems ?? []).toEqual([]);
  expect(seen.roots).toEqual([methodPackRoot("fx")]);
  expect(seen.roots![0].startsWith(pack.itemPath) || existsSync(seen.roots![0])).toBe(true);
  expect(seen.selected).toEqual(["m1"]);
});

test("a method whose source has no map answers null; an unknown or missing pack is refused", async () => {
  await install();
  expect(await (await get("/api/methods/map?pack=fx")).json()).toEqual({ map: null });
  registerMethodSource("fx", { check: async () => ({ latest: "1" }), stage: async () => ({}) });
  expect(await (await get("/api/methods/map?pack=fx")).json()).toEqual({ map: null });
  expect((await get("/api/methods/map?pack=nope")).status).toBe(404);
  expect((await get("/api/methods/map")).status).toBe(400);
});

test("a fork's map is its base pack's, for the base pack's selection", async () => {
  await install();
  const seen: { roots?: string[]; selected?: string[] } = {};
  registerMethodSource("fx", mapSource(seen));
  await setModuleSelection("fx", ["m2"]);
  const map = await getMethodMap(fork());
  expect(map?.nodes.length).toBe(5);
  expect(seen.selected).toEqual(["m1", "m2"]);
});

test("a malformed map is an error naming the pack; what cannot be placed is named in problems", async () => {
  expect(() => checkMethodMap("fx", { stages: "plan", nodes: [], edges: [] })).toThrow(MethodMapError);
  expect(() => checkMethodMap("fx", { stages: [], nodes: [{ label: "no id" }], edges: [] })).toThrow(/fx/);
  const checked = checkMethodMap("fx", {
    ...MAP,
    nodes: [...MAP.nodes, { id: "lost", label: "Lost", stage: "nowhere", module: "m1" }],
    edges: [...MAP.edges, { from: "brief", to: "ghost", kind: "before" }],
    paths: [{ id: "p", label: "P", nodes: ["build", "ghost"] }],
  });
  expect(checked.nodes.map((n) => n.id)).not.toContain("lost");
  expect(checked.edges.some((e) => e.to === "ghost")).toBe(false);
  expect(checked.paths![0].nodes).toEqual(["build"]);
  expect(checked.problems).toEqual([
    expect.stringContaining('"lost"'),
    expect.stringContaining('"ghost"'),
    expect.stringContaining('"ghost"'),
  ]);
});

test("the map route reports a malformed map as the pack's error", async () => {
  await install();
  registerMethodSource("fx", mapSource({}, { stages: [], nodes: "x", edges: [] } as unknown as MethodMap));
  const res = await get("/api/methods/map?pack=fx");
  expect(res.status).toBe(502);
  expect(((await res.json()) as { error: string }).error).toContain("fx");
});

test("layout: a stage's nodes are columned by their longest 'before' chain; a cycle does not hang", () => {
  const layout = layoutMap(MAP);
  const plan = layout.lanes.find((l) => l.stage.id === "plan")!;
  expect(plan.columns).toEqual([["brief"], ["prd"], ["arch"]]);
  expect(layout.lanes.find((l) => l.stage.id === "anytime")!.columns).toEqual([["help"]]);
  const cyclic = layoutMap({
    ...MAP,
    edges: [
      { from: "brief", to: "prd", kind: "before" },
      { from: "prd", to: "brief", kind: "before" },
    ],
  });
  expect(cyclic.lanes.find((l) => l.stage.id === "plan")!.columns.flat().sort()).toEqual(["arch", "brief", "prd"]);
});

test("Setup and module selection through a fork's id change what the fork's runs read", async () => {
  await install();
  const id = fork();
  await setModuleSelection(id, ["m2"]);
  expect(await selectedModules(getMethod("fx")!)).toEqual(["m1", "m2"]);
  await saveSetup(id, { team: {}, user: { user_name: "Ada" } });
  expect((await readSetupAnswers("fx")).user.user_name).toBe("Ada");
  const res = await getModulesRoute(new NextRequest(`http://bos.test/api/methods/modules?pack=${id}`));
  expect(((await res.json()) as { selected: string[] }).selected).toEqual(["m1", "m2"]);
});
