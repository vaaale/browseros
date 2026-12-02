// A method's modules are a real selection, and its setup answers become the
// method's own config (075 US2 – US4; FR-001, FR-004 – FR-008).
//
//   npm run test:unit -- tests/specs/method-modules-setup.test.ts
//
// Before 075:
//   - a module selection registered agent roots and nothing else — every skill
//     of every module was seeded regardless (M6) — and a deselected module's
//     root stayed registered until restart (`installMethodPack` only sets);
//   - `selectedModules` hid a damaged selection behind `catch { /* … */ }`;
//   - client and server disagreed on defaults (`default !== false` vs truthy);
//   - BMAD's config was never written, so `bmad-build` halted on its first
//     command (`config_utils.py`: "required TOML file not found").
// Driven through the real install, the method skill read, and the routes.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest, agentRoots } from "../../src/lib/agent/subagents/roots";
import { listMethodSkills } from "../../src/lib/agent/skills/method-skills";
import { isDefaultModule } from "../../src/lib/specs/method/types";
import { selectedModules, setModuleSelection } from "../../src/lib/specs/method/modules";
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import { getSetup, saveSetup } from "../../src/lib/specs/method/setup";
import { installProjectRuntime } from "../../src/lib/specs/method/project-runtime";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";

/** 079: user-specs keeps one runtime per Project, written on a feature branch. */
const BRANCH = "bos/testfixture-method-home";
const APP = { store: "user-specs", project: "app" };
import { GET as getModules, POST as postModules } from "../../src/app/api/methods/modules/route";
import { GET as getSetupRoute, POST as postSetupRoute } from "../../src/app/api/methods/setup/route";
import { branchCopy } from "./_branch-copy";

let env: ReturnType<typeof useTestDataDir>;

test.beforeEach(() => {
  env = useTestDataDir("method-modules-setup");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function install(opts: Parameters<typeof writeMethodPack>[1]) {
  const pack = writeMethodPack(env.dir, { packId: "fx", ...opts });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  return pack;
}

test("one default rule: a required module and a default one are selected; anything else is not", () => {
  expect(isDefaultModule({ id: "a", required: true })).toBe(true);
  expect(isDefaultModule({ id: "b", default: true })).toBe(true);
  expect(isDefaultModule({ id: "c" })).toBe(false);
  expect(isDefaultModule({ id: "d", default: false })).toBe(false);
});

test("deselecting a module unregisters its agent root at once; a required one cannot be deselected", async () => {
  await install({ modules: [{ id: "m1", required: true, agents: ["a1"] }, { id: "m2", agents: ["a2"] }] });
  await setModuleSelection("fx", ["m1", "m2"]);
  expect(agentRoots().map((r) => r.packId)).toContain("fx:m2");
  const after = await setModuleSelection("fx", []);
  expect(after.stored, "the required module stays").toEqual(["m1"]);
  expect(agentRoots().map((r) => r.packId)).not.toContain("fx:m2");
  expect(agentRoots().map((r) => r.packId)).toContain("fx:m1");
});

test("a damaged selection file is an error naming it, never 'nothing selected'", async () => {
  await install({ modules: [{ id: "m1", default: true }] });
  const file = join(env.dir, "system", "config", "fx", "modules.json");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "{ not json");
  await expect(selectedModules(getMethod("fx")!)).rejects.toThrow(file);
});

test("a method's skills are those of its selected modules, plus the ones no module claims", async () => {
  await install({
    skills: ["s1", "s2", "s3"],
    modules: [{ id: "m1", default: true }, { id: "m2" }],
    moduleSkills: { m1: ["s1"], m2: ["s2"] },
  });
  expect((await listMethodSkills("fx")).map((s) => s.id)).toEqual(["s1", "s3"]);
  await setModuleSelection("fx", ["m1", "m2"]);
  expect((await listMethodSkills("fx")).map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
});

test("the modules route reports what is declared and selected, and saves a selection", async () => {
  await install({ modules: [{ id: "m1", required: true }, { id: "m2" }] });
  const res = await getModules(new NextRequest("http://bos.test/api/methods/modules?pack=fx"));
  const body = (await res.json()) as { declared: { id: string }[]; selected: string[] };
  expect(body.declared.map((m) => m.id)).toEqual(["m1", "m2"]);
  expect(body.selected).toEqual(["m1"]);
  const save = await postModules(new NextRequest("http://bos.test/api/methods/modules", { method: "POST", body: JSON.stringify({ pack: "fx", modules: ["m2"] }) }));
  expect(save.status).toBe(200);
  expect((await save.json()) as { stored: string[] }).toEqual(expect.objectContaining({ stored: ["m1", "m2"] }));
});

/** A source that declares one question and renders answers into `<runtime>/config.txt`. */
const SETUP_SOURCE: MethodSource = {
  check: async () => ({ latest: "1" }),
  stage: async () => ({}),
  setup: async () => ({
    modules: [{ code: "m1", label: "Module one", questions: [{ key: "user_name", prompt: "Your name?", type: "text", default: "BMad", scope: "user" }] }],
  }),
  renderConfig: async ({ runtimeDir, answers, selected }) => {
    const file = join(runtimeDir, "config.txt");
    writeFileSync(file, `user_name=${String(answers.user?.user_name ?? answers.team?.user_name ?? "")};modules=${selected.join(",")}\n`);
    return { written: ["config.txt"] };
  },
};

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

test("setup answers are stored, and become the method's config where its runtime is installed — and only there", async () => {
  await install({ modules: [{ id: "m1", required: true }], projectRuntime: true });
  registerMethodSource("fx", SETUP_SOURCE);
  const repo = await bindUserSpecs();

  const setup = await getSetup("fx", BRANCH);
  expect(setup.modules[0].questions[0]).toEqual(expect.objectContaining({ key: "user_name", default: "BMad", scope: "user" }));
  expect(setup.homes.map((h) => `${h.store}/${h.project}`)).toContain("user-specs/app");
  expect(setup.homes.find((h) => h.project === "app")?.installed).toBe(false);

  await saveSetup("fx", { team: {}, user: { user_name: "Alex" } }, BRANCH);
  expect(existsSync(join(repo, "_fx")), "saving never installs into a repository by itself").toBe(false);

  const installed = await installProjectRuntime(APP, BRANCH);
  expect(installed.blocked).toBeUndefined();
  expect(readFileSync(join(repo, "_fx", "config.txt"), "utf8")).toBe("user_name=Alex;modules=m1\n");
  expect(existsSync(join(repo, "_fx", "scripts", "tool.py"))).toBe(true);

  await saveSetup("fx", { team: {}, user: { user_name: "Ada" } }, BRANCH);
  expect(readFileSync(join(repo, "_fx", "config.txt"), "utf8"), "a store that has the runtime is refreshed").toBe("user_name=Ada;modules=m1\n");
});

test("the setup route is a thin delegate", async () => {
  await install({ modules: [{ id: "m1", required: true }], projectRuntime: true });
  registerMethodSource("fx", SETUP_SOURCE);
  const got = await getSetupRoute(new NextRequest("http://bos.test/api/methods/setup?pack=fx"));
  expect(got.status).toBe(200);
  const saved = await postSetupRoute(new NextRequest("http://bos.test/api/methods/setup", { method: "POST", body: JSON.stringify({ pack: "fx", answers: { team: {}, user: { user_name: "Al" } } }) }));
  expect(saved.status).toBe(200);
  const bad = await postSetupRoute(new NextRequest("http://bos.test/api/methods/setup", { method: "POST", body: JSON.stringify({ pack: "fx", answers: "nope" }) }));
  expect(bad.status).toBe(400);
});

// 081 D6: a method with no `projectRuntime` was shown "not installed" with an
// Install button that answered 409 ("declares no project runtime").
test("a method with no runtime says so, and offers nothing to install", async () => {
  await install({ modules: [{ id: "m1", required: true }] });
  await bindUserSpecs();
  const setup = await getSetup("fx", BRANCH);
  expect(setup.runtime).toBe(false);
  expect(setup.homes.every((h) => !h.installed)).toBe(true);
  await install({ modules: [{ id: "m1", required: true }], projectRuntime: true });
  expect((await getSetup("fx", BRANCH)).runtime).toBe(true);
});
