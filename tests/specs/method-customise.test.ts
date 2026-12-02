// Customising a method's workflow (078): BOS's side of the one writer.
//
//   npm run test:unit -- tests/specs/method-customise.test.ts
//
// The method writes its own override format (`MethodSource.customize`); BOS
// owns the request — which project, which layer — and its gate: a project the
// method governs WITH its runtime installed (077's rule), a well-formed edit,
// and a refusal the method gives reported as a refusal (409), not a failure.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod, registerMethod, methodPackRoot } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import { isCustomiseEdit, type CustomiseEdit, type MethodTopology } from "../../src/lib/specs/method/types";
import { customiseWorkflow } from "../../src/lib/specs/method/inside";
import { installProjectRuntime } from "../../src/lib/specs/method/project-runtime";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";

/** 079: user-specs keeps one runtime per Project, written on a feature branch. */
const BRANCH = "bos/testfixture-method-home";
const APP = { store: "user-specs", project: "app" };
import { POST as postCustomise } from "../../src/app/api/methods/customize/route";
import { branchCopy } from "./_branch-copy";
import { stubConversationBranch, type ConversationBranchStub } from "./_conversation-branch";

let env: ReturnType<typeof useTestDataDir>;
const CONV = "conv-testfixture-methods";
let conv: ConversationBranchStub;

test.beforeEach(() => {
  env = useTestDataDir("method-customise");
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

async function installAndBind(): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }], projectRuntime: true });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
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

const TOPOLOGY: MethodTopology = { skill: "build", label: "Build", steps: [{ id: "s", label: "S", gates: [], spawns: [] }], routes: [], settings: [] };

/** Writes `<runtime>/custom/<skill>.toml` with one line per edit; refuses op "remove". */
function writer(seen: { dryRun?: boolean; runtimeDir?: string; scope?: string }): MethodSource {
  return {
    check: async () => ({ latest: "1" }),
    stage: async () => ({}),
    customize: async ({ skill, runtimeDir, scope, edit, dryRun }) => {
      Object.assign(seen, { dryRun, runtimeDir, scope });
      if (edit.op === "remove") throw Object.assign(new Error("BMAD's merge can only add to this list."), { name: "CustomiseRefused" });
      const file = join(runtimeDir, "custom", `${skill}${scope === "user" ? ".user" : ""}.toml`);
      const before = existsSync(file) ? readFileSync(file, "utf8") : "";
      const after = `${before}${edit.op} ${edit.key}\n`;
      if (!dryRun) {
        mkdirSync(join(runtimeDir, "custom"), { recursive: true });
        writeFileSync(file, after);
      }
      return { file, before, after, topology: TOPOLOGY };
    },
  };
}

const post = (body: unknown) =>
  postCustomise(new NextRequest("http://bos.test/api/methods/customize", { method: "POST", body: JSON.stringify(body) }));

const DISABLE: CustomiseEdit = { op: "disable", key: "workflow.review_layers", entry: "hunter" };

test("a dry run writes nothing; a save writes the method's own override in the project's runtime", async () => {
  const repo = await installAndBind();
  await installProjectRuntime(APP, BRANCH);
  const seen: { dryRun?: boolean; runtimeDir?: string } = {};
  registerMethodSource("fx", writer(seen));

  const preview = await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: DISABLE, dryRun: true });
  expect(preview.status).toBe(200);
  expect(seen.dryRun).toBe(true);
  expect(existsSync(join(repo, "_fx", "custom", "build.toml"))).toBe(false);

  const saved = await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: DISABLE });
  expect(saved.status).toBe(200);
  expect(seen.dryRun).toBe(false);
  expect(seen.runtimeDir).toBe(join(repo, "_fx"));
  expect(readFileSync(join(repo, "_fx", "custom", "build.toml"), "utf8")).toBe("disable workflow.review_layers\n");
  const body = (await saved.json()) as { topology: MethodTopology };
  expect(body.topology.label).toBe("Build");
});

test("a refusal from the method is a 409 with its reason, and nothing is written", async () => {
  const repo = await installAndBind();
  await installProjectRuntime(APP, BRANCH);
  registerMethodSource("fx", writer({}));
  const res = await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: { op: "remove", key: "workflow.persistent_facts", value: "x" } });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain("can only add");
  expect(existsSync(join(repo, "_fx", "custom"))).toBe(false);
});

test("a project is required, and must have the runtime; a malformed edit or layer is refused before the method sees it", async () => {
  await installAndBind();
  const seen: { dryRun?: boolean } = {};
  registerMethodSource("fx", writer(seen));
  expect((await post({ pack: "fx", skill: "build", scope: "project", edit: DISABLE })).status).toBe(400);
  const notInstalled = await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: DISABLE });
  expect(notInstalled.status).toBe(400);
  expect(((await notInstalled.json()) as { error: string }).error).toMatch(/runtime/i);
  await installProjectRuntime(APP, BRANCH);
  // The runtime on base too, as a promote would leave it — so the request with
  // no branch gets past "not installed" to the store's gate, which is the
  // point of it.
  const base = join(specsRoot(), "user-specs");
  cpSync(join(branchCopy(BRANCH), "app", "_fx"), join(base, "app", "_fx"), { recursive: true });
  const noBranch = await post({ pack: "fx", store: "user-specs", project: "app", skill: "build", scope: "project", edit: DISABLE, dryRun: true });
  expect(noBranch.status, "079: a customisation is a write — the store's gate applies, a preview included").toBe(400);
  expect(((await noBranch.json()) as { error: string }).error).toMatch(/feature branch/);
  expect((await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "team", edit: DISABLE })).status).toBe(400);
  expect((await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: { op: "disable", key: "k" } })).status).toBe(400);
  expect((await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: { op: "explode", key: "k" } })).status).toBe(400);
  expect(seen.dryRun, "the method was never asked").toBeUndefined();
});

test("a method that cannot be customised here says so", async () => {
  await installAndBind();
  await installProjectRuntime(APP, BRANCH);
  const res = await post({ pack: "fx", store: "user-specs", project: "app", conversationId: CONV, skill: "build", scope: "project", edit: DISABLE });
  expect(res.status).toBe(404);
});

test("a fork customises through its base pack", async () => {
  await installAndBind();
  await installProjectRuntime(APP, BRANCH);
  const seen: { scope?: string } = {};
  registerMethodSource("fx", writer(seen));
  registerMethod({ ...getMethod("fx")!, id: "fx-mine", label: "Mine" }, methodPackRoot("fx"), "fx");
  const out = await customiseWorkflow("fx-mine", { store: "user-specs", project: "app", branch: BRANCH, skill: "build", scope: "user", edit: DISABLE, dryRun: true });
  expect(out.topology.label).toBe("Build");
  expect(seen.scope).toBe("user");
});

test("the edit shape", () => {
  expect(isCustomiseEdit({ op: "set", key: "workflow.a", value: 3 })).toBe(true);
  expect(isCustomiseEdit({ op: "reset", key: "workflow.a" })).toBe(true);
  expect(isCustomiseEdit({ op: "upsert", key: "workflow.l", entry: { code: "x", name: "X" } })).toBe(true);
  expect(isCustomiseEdit({ op: "upsert", key: "workflow.l", entry: { code: 1 } })).toBe(false);
  expect(isCustomiseEdit({ op: "append", key: "workflow.l" })).toBe(false);
  expect(isCustomiseEdit({ op: "set", key: "", value: "x" })).toBe(false);
});
