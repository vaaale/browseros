// A method's units imply one another, its runtime has a marker, and it binds
// only where it can run (083 FR-001, FR-002, FR-004).
//
//   npm run test:unit -- tests/specs/method-profile-kinds.test.ts
//
// OpenSpec's profile: choosing archive (or bulk-archive) brings sync, which
// they run inline. Its root `<repo>/openspec/` exists from registration, so
// "the directory exists" cannot mean "installed" — `config.yaml` does. And its
// CLI finds a root only in a registered repository (Alex, 2026-11-22: "Registered
// repositories only"), so binding a user-specs store or an item to it is refused.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { setModuleSelection } from "../../src/lib/specs/method/modules";
import { ensureStores } from "../../src/lib/specs/seed";
import { registerRepository } from "../../src/lib/specs/repositories";
import { setMethodBinding } from "../../src/lib/specs/method/binding";
import { projectRuntimeStatus, refreshProjectRuntimes } from "../../src/lib/specs/method/project-runtime";
import { createItemSpec } from "../../src/lib/specs/create";
import { getInstalledItem } from "../../src/system/items/installed";
import { canBindTo, toMethodSummary } from "../../src/lib/specs/method/types";
import { getMethod } from "../../src/lib/specs/method/registry";
import { validateDescriptor } from "../../src/lib/specs/method/validate";
import { getRegistration } from "../../src/lib/config/registry";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { branchCopy } from "./_branch-copy";

const BRANCH = "bos/testfixture-profile-kinds";

/** A branch FOR registered repository `repoId` — a BrowserOS branch does not
 *  couple one (branch-route.ts, the Supervisor's own rule); a project branch
 *  scoped to it does. Its writes land on the repository's copy on that branch
 *  (no Supervisor: a worktree of it, `branchCopy`). */
async function repositoryBranch(repoId: string): Promise<string> {
  const branch = `prj/testfixture-profile-${repoId}`;
  await setBranchScope(branch, { kind: "repository", repoId });
  return branch;
}
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-profile-kinds");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function install(patch: (d: Record<string, unknown>) => void): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx", projectRuntime: true });
  const file = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  patch(d);
  writeFileSync(file, JSON.stringify(d, null, 2));
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  return pack.itemPath;
}

test("a module implies another: archive brings sync", async () => {
  await install((d) => {
    d.modules = [
      { id: "explore", default: true },
      { id: "archive", default: true, implies: ["sync"] },
      { id: "sync" },
    ];
  });
  expect((await setModuleSelection("fx", ["archive"])).stored).toEqual(["archive", "sync"]);
  expect((await setModuleSelection("fx", ["explore"])).stored).toEqual(["explore"]);
});

test("a runtime with a marker is installed only when the marker is there", async () => {
  await install((d) => {
    d.storeRoot = "openspec";
    d.projectRuntime = { dir: "openspec", from: "runtime", preserve: ["config.yaml"], marker: "config.yaml" };
  });
  const repo = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "fx" });
  // Registration created <repo>/openspec — the directory alone is not the runtime.
  const before = await projectRuntimeStatus({ store: "shop" }, BRANCH);
  expect(before.missing).toBe(true);
  mkdirSync(join(repo.repoRoot, "openspec"), { recursive: true });
  writeFileSync(join(repo.repoRoot, "openspec", "config.yaml"), "schema: spec-driven\n");
  expect((await projectRuntimeStatus({ store: "shop" }, BRANCH)).missing).toBe(false);
});

test("a method that runs only in registered repositories refuses other stores, by name", async () => {
  await install((d) => {
    d.storeKinds = ["arbitrary"];
  });
  await ensureStores();
  await expect(setMethodBinding({ storeId: "user-specs", methodId: "fx", branch: BRANCH })).rejects.toThrow(/registered repositor/i);
  const repo = await registerRepository({ id: "ok-repo", kind: "arbitrary", workflow: "fx" });
  expect(repo.workflow).toMatch(/fx/);
});

test("a new item cannot be created under a method that runs only in registered repositories", async () => {
  await install((d) => {
    d.storeKinds = ["arbitrary"];
  });
  // Refused BEFORE anything is written: the item would otherwise exist, with a
  // first artifact named for a method that cannot be bound to it.
  await expect(
    createItemSpec({ name: "Shop", id: "shop-item", specBody: "# Shop\n", workflow: "fx", branch: BRANCH }),
  ).rejects.toThrow(/registered repositor/i);
  expect(await getInstalledItem("shop-item")).toBeFalsy();
});

test("the method picker sees where a method can be bound", async () => {
  await install((d) => {
    d.storeKinds = ["arbitrary"];
  });
  // What /api/methods hands the picker, and the rule the picker filters by —
  // the same rule the binding gate refuses by.
  const summary = toMethodSummary(getMethod("fx")!);
  expect(summary.storeKinds).toEqual(["arbitrary"]);
  expect(canBindTo(summary, "arbitrary")).toBe(true);
  expect(canBindTo(summary, "user-specs")).toBe(false);
  expect(canBindTo(summary, "item")).toBe(false);
  expect(canBindTo({ storeKinds: undefined }, "item")).toBe(true);
});

test("a descriptor naming a module or a store kind that does not exist is unsound", async () => {
  await install(() => {});
  const d = getMethod("fx")!;
  const problems = validateDescriptor({
    ...d,
    modules: [{ id: "archive", implies: ["snyc"] }],
    storeKinds: ["arbitary" as never],
  });
  expect(problems.map((p) => p.code)).toEqual(expect.arrayContaining(["unknown-module", "unknown-store-kind"]));
  expect(problems.find((p) => p.code === "unknown-module")?.message).toMatch(/snyc/);
  expect(validateDescriptor({ ...d, modules: [{ id: "archive", implies: ["sync"] }, { id: "sync" }], storeKinds: ["arbitrary"] })).toEqual([]);
});

test("binding installs a marked runtime once; the marker file is the repository's after that", async () => {
  const pack = await install((d) => {
    d.storeRoot = "openspec";
    d.storeKinds = ["arbitrary"];
    d.projectRuntime = { dir: "openspec", from: "runtime", preserve: ["config.yaml"], marker: "config.yaml" };
  });
  writeFileSync(join(pack, "method", "runtime", "config.yaml"), "schema: spec-driven\n");
  // Added with the method, so its store is where the method keeps its specs.
  const repo = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "fx" });
  const shopBranch = await repositoryBranch("shop");
  const config = join(branchCopy(shopBranch), "openspec", "config.yaml");
  expect(existsSync(config)).toBe(false);
  await setMethodBinding({ storeId: "shop", methodId: "fx", branch: shopBranch, force: true });
  expect(readFileSync(config, "utf8")).toBe("schema: spec-driven\n");
  expect(existsSync(join(repo.repoRoot, "openspec", "config.yaml")), "the user's own checkout is untouched").toBe(false);
  expect((await projectRuntimeStatus({ store: "shop" }, shopBranch)).missing).toBe(false);
  // The user's from here on: a refresh (a release, a Setup save) leaves it.
  writeFileSync(config, "schema: my-fork\n");
  await refreshProjectRuntimes("fx", shopBranch);
  expect(readFileSync(config, "utf8")).toBe("schema: my-fork\n");
});

test("a method that runs only in registered repositories cannot be the default for every store", async () => {
  // The global default governs every store and new item that binds nothing —
  // user-specs included — so it would bind OpenSpec where it cannot run, by
  // inheritance instead of by a binding the gate could refuse.
  await install((d) => {
    d.storeKinds = ["arbitrary"];
  });
  const reg = getRegistration("build-studio")!;
  await expect(reg.save({ defaultMethod: "fx" })).rejects.toThrow(/registered repositor/i);
  expect((await reg.load()).defaultMethod).toBe("spec-kit");
});

test("a repository whose store is not where the method keeps its specs is not rebound to it in place", async () => {
  // Found end to end (085): a repository added with no method has its store at
  // the repository root. Binding it to a method that keeps its specs in
  // `openspec/` left the store at the root, so nothing the method (or its CLI)
  // writes there was ever discovered — silently.
  await install((d) => {
    d.storeRoot = "openspec";
  });
  const repo = await registerRepository({ id: "plain", kind: "arbitrary" });
  const manifest = readFileSync(join(repo.storeRoot, "spec-store.json"), "utf8");
  await expect(setMethodBinding({ storeId: "plain", methodId: "fx", branch: BRANCH, force: true })).rejects.toThrow(/openspec\/.*add it again/is);
  expect(readFileSync(join(repo.storeRoot, "spec-store.json"), "utf8"), "nothing written").toBe(manifest);
  const fitted = await registerRepository({ id: "fitted", kind: "arbitrary", workflow: "fx" });
  await expect(setMethodBinding({ storeId: "fitted", methodId: "fx", branch: await repositoryBranch("fitted"), force: true })).resolves.toBeDefined();
  expect(fitted.storeRoot).toBe(join(fitted.repoRoot, "openspec"));
});
