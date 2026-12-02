// A method's runtime per BOS Project, installed on bind, behind the store's
// own write gate (079).
//
//   npm run test:unit -- tests/specs/method-runtime-homes.test.ts
//
// Before 079:
//   - `{project-root}` was the store's REPOSITORY (`projectRootFor` answered
//     `store.repoRoot`), so every Project in `user-specs` shared one `_bmad/`;
//   - the install wrote with `fs` straight into that repository — no feature
//     branch required, unlike every other spec write (`prepareWrite`), so it
//     could land on a store's base checkout (050 FR-013's broken promise);
//   - binding a method installed nothing (rule 2, which Alex replaced on
//     2026-11-21: "install automatically on bind").
// `{project-root}` is now where the work's code lives, by the store's KIND:
// a `user-specs` Project folder, a registered repository's root, an item's
// folder.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { createProjectIn } from "../../src/lib/specs/lifecycle";
import { setMethodBinding } from "../../src/lib/specs/method/binding";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { branchCopy } from "./_branch-copy";
import {
  runtimeHome,
  installProjectRuntime,
  projectRuntimeStatus,
  homesGovernedBy,
} from "../../src/lib/specs/method/project-runtime";

const BRANCH = "bos/testfixture-runtime-homes";
/** A branch for the registered repository "shop": a BrowserOS branch does not
 *  couple it (branch-route.ts — the Supervisor's own rule), a project's does. */
const SHOP_BRANCH = "prj/testfixture-runtime-homes";

let env: ReturnType<typeof useTestDataDir>;

test.beforeEach(() => {
  env = useTestDataDir("method-runtime-homes");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
}

/** The fixture pack `fx` (runtime dir `_fx`), installed; user-specs with two
 *  Projects ON BASE (a fixture commit), so they exist with a branch and
 *  without. Returns user-specs' copy on BRANCH, where every write below lands
 *  (no Supervisor: a worktree of the store on the branch). */
async function setup(): Promise<string> {
  // `docs`: where registeredRepository() keeps the store, as a repository
  // added with fx would (085 refuses rebinding one whose store is elsewhere).
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }], projectRuntime: true, storeRoot: "docs" });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  await ensureStores();
  const base = join(specsRoot(), "user-specs");
  for (const [id, label] of [["checkout", "Checkout"], ["billing", "Billing"]]) {
    mkdirSync(join(base, id), { recursive: true });
    writeFileSync(join(base, id, "project.json"), JSON.stringify({ label }) + "\n");
  }
  git(base, ["add", "-A"]);
  git(base, ["commit", "-q", "-m", "fixture: two Projects"]);
  return branchCopy(BRANCH);
}

/** A registered repository whose store lives in `<repo>/docs`, bound to `fx`. */
function registeredRepository(): string {
  const repo = join(env.dir, "repositories", "shop");
  mkdirSync(join(repo, "docs"), { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "README.md"), "# shop\n");
  writeFileSync(
    join(repo, "docs", "spec-store.json"),
    JSON.stringify({ label: "shop", owner: "user", writable: true, requiresPromote: false, kind: "arbitrary", method: "fx" }, null, 2),
  );
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "register"]);
  execFileSync("ln", ["-s", join(repo, "docs"), join(specsRoot(), "shop")]);
  return repo;
}

test("{project-root} follows the store's kind: a user-specs Project, a repository root, never the system store", async () => {
  const userSpecs = await setup();
  const repo = registeredRepository();

  expect((await runtimeHome({ store: "user-specs", project: "checkout" }, BRANCH)).path).toBe(join(userSpecs, "checkout"));
  expect((await runtimeHome({ store: "user-specs", project: "billing" }, BRANCH)).path).toBe(join(userSpecs, "billing"));
  await expect(runtimeHome({ store: "user-specs" }, BRANCH)).rejects.toThrow(/Project/);
  // Not on BRANCH: where it is as BRANCH sees it — base — and not writable there.
  const shop = await runtimeHome({ store: "shop" }, BRANCH);
  expect(shop.path).toBe(repo);
  expect(shop.writable).toBe(false);
  expect(shop.why).toMatch(/not part of branch/);
  await expect(runtimeHome({ store: "bos-system-specs" }, BRANCH)).rejects.toThrow(/read-only/);
});

test("installing goes through the store's write gate: no feature branch, nothing written", async () => {
  const userSpecs = await setup();
  const base = join(specsRoot(), "user-specs");
  const home = await runtimeHome({ store: "user-specs", project: "checkout" });
  expect(home.writable).toBe(false);
  expect(home.why).toMatch(/feature branch/);

  // Bound by hand, so the bind hook does not install first — on base, before
  // BRANCH is cut from it, so the branch carries it too.
  writeFileSync(join(base, "spec-store.json"), JSON.stringify({ label: "User specs", owner: "user", writable: true, requiresPromote: false, method: "fx" }));
  git(base, ["add", "-A"]);
  git(base, ["commit", "-q", "-m", "fixture: bound to fx"]);
  const refused = await installProjectRuntime({ store: "user-specs", project: "checkout" });
  expect(refused.blocked).toMatch(/feature branch/);
  expect(existsSync(join(base, "checkout", "_fx"))).toBe(false);

  const done = await installProjectRuntime({ store: "user-specs", project: "checkout" }, BRANCH);
  expect(done.blocked).toBeUndefined();
  expect(existsSync(join(userSpecs, "checkout", "_fx", "scripts", "tool.py"))).toBe(true);
  expect(existsSync(join(userSpecs, "billing", "_fx")), "each Project has its own").toBe(false);
  expect(existsSync(join(userSpecs, "_fx")), "never the store's repository root").toBe(false);
  expect(existsSync(join(base, "checkout", "_fx")), "and never base: the install rides the branch").toBe(false);
  expect((await projectRuntimeStatus({ store: "user-specs", project: "checkout" }, BRANCH)).missing).toBe(false);
});

test("binding a store installs the runtime in every Project it governs; a Project created later gets it too", async () => {
  const userSpecs = await setup();
  const out = await setMethodBinding({ storeId: "user-specs", methodId: "fx", branch: BRANCH });
  expect(out.installed.map((h) => h.project).sort()).toEqual(["billing", "checkout"]);
  expect(existsSync(join(userSpecs, "checkout", "_fx", "scripts", "tool.py"))).toBe(true);
  expect(existsSync(join(userSpecs, "billing", "_fx", "scripts", "tool.py"))).toBe(true);

  await createProjectIn("user-specs", "Search", { branch: BRANCH });
  expect(existsSync(join(userSpecs, "search", "_fx", "scripts", "tool.py"))).toBe(true);

  const homes = await homesGovernedBy("fx", BRANCH);
  expect(homes.map((h) => `${h.store}/${h.project ?? ""}`).sort()).toEqual(["user-specs/billing", "user-specs/checkout", "user-specs/search"]);
});

/** An item in one of the user's marketplaces, installed (data/system/<id>). */
function marketplaceItem(id: string): string {
  const apps = join(env.dir, "user-marketplaces", "my-apps");
  mkdirSync(apps, { recursive: true });
  git(apps, ["init", "-q", "-b", "main"]);
  writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ id: "my-apps", name: "My Apps", version: "1.0.0", items: [] }, null, 2));
  const item = join(apps, "items", id);
  mkdirSync(join(item, "spec"), { recursive: true });
  writeFileSync(join(item, "spec", "spec.md"), `# ${id}\n`);
  writeFileSync(join(item, "spec", "spec-store.json"), JSON.stringify({ method: "fx" }, null, 2) + "\n");
  git(apps, ["add", "-A"]);
  git(apps, ["commit", "-q", "-m", "init"]);
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", id));
  return item;
}

test("an item's runtime goes beside its code: items/<id>/, not its spec folder", async () => {
  await setup();
  const item = marketplaceItem("tracker");
  expect((await runtimeHome({ store: "item-tracker" }, BRANCH)).path).toBe(item);
});

test("binding a registered repository installs at its root — on the repository's branch", async () => {
  await setup();
  const repo = registeredRepository();
  await setBranchScope(SHOP_BRANCH, { kind: "repository", repoId: "shop" });
  await setMethodBinding({ storeId: "shop", methodId: "fx", branch: SHOP_BRANCH, force: true });
  // The repository's copy on its branch (no Supervisor: a worktree of it).
  const onBranch = branchCopy(SHOP_BRANCH);
  expect(existsSync(join(onBranch, "_fx", "scripts", "tool.py"))).toBe(true);
  expect(existsSync(join(onBranch, "docs", "_fx"))).toBe(false);
  expect(existsSync(join(repo, "_fx")), "the user's own checkout is untouched").toBe(false);
});

test("binding to a method without a runtime installs nothing", async () => {
  const userSpecs = await setup();
  const out = await setMethodBinding({ storeId: "user-specs", methodId: "spec-kit", branch: BRANCH });
  expect(out.installed).toEqual([]);
  expect(existsSync(join(userSpecs, "checkout", "_fx"))).toBe(false);
});
