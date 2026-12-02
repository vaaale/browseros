// spec-kit's runtime and modules in a registered repository (090 FR-004, FR-005).
//
//   npm run test:unit -- tests/specs/speckit-runtime.test.ts
//
// Setup installs `.specify/` from the pack (or the active release) as
// upstream's `specify init` writes it, keeping what upstream treats as the
// project's own (the constitution, overrides, presets, hook registrations). A
// module is one of upstream's bundled extensions: choosing it does what
// `specify extension add` does — the extension's folder into
// `.specify/extensions/<id>/`, its hooks into `.specify/extensions.yml` — and a
// module dropped later is taken out, leaving everything else in that file.
// The oracle for `extensions.yml` is upstream's own, after installing all five.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parse } from "yaml";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { installProjectRuntime } from "../../src/lib/specs/method/project-runtime";
import { selectModules } from "../../src/lib/specs/method/modules";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { branchCopy } from "./_branch-copy";

/** A branch FOR the repository "shop" — a BrowserOS branch does not couple a
 *  registered project (branch-route.ts, the Supervisor's own rule). Its writes
 *  land on the repository's copy on it (no Supervisor: a worktree, `onBranch`). */
const BRANCH = "prj/testfixture-speckit-runtime";
const onBranch = () => branchCopy(BRANCH);
const FIX = join(__dirname, "..", "fixtures", "speckit-1.4.5");
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("speckit-runtime");
  __resetMethodsForTest();
  await ensureStores();
  await setBranchScope(BRANCH, { kind: "repository", repoId: "shop" });
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

/** A repository registered under vanilla spec-kit: its store is the repository root. */
function repository(): string {
  const repo = join(env.dir, "repositories", "shop");
  mkdirSync(join(repo, "specs"), { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "spec-store.json"), JSON.stringify({ label: "shop", owner: "user", writable: true, requiresPromote: false, kind: "arbitrary", method: "spec-kit" }, null, 2));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "register"]);
  execFileSync("ln", ["-s", repo, join(specsRoot(), "shop")]);
  return repo;
}

async function chooseModules(ids: string[]): Promise<void> {
  ensureBuiltinMethod();
  await selectModules(getMethod("spec-kit")!, ids);
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel = "") => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), rel + e.name + "/");
      else out.push(rel + e.name);
    }
  };
  walk(dir);
  return out.sort();
}

test("Setup writes .specify/ as upstream's init does, at the repository root", async () => {
  repository();
  const repo = onBranch();
  const r = await installProjectRuntime({ store: "shop" }, BRANCH);
  expect(r.blocked).toBeUndefined();
  const spec = join(repo, ".specify");
  expect(files(spec)).toEqual(files(join(FIX, "claude-runtime")).filter((f) => f !== "workflows/workflow-registry.json" && f !== "init-options.json").concat(["init-options.json", "workflows/workflow-registry.json"]).sort());
  expect(readFileSync(join(spec, "scripts", "bash", "setup-plan.sh"), "utf8")).toBe(readFileSync(join(FIX, "claude-runtime", "scripts", "bash", "setup-plan.sh"), "utf8"));
});

test("a refresh replaces the scripts and keeps the project's own constitution", async () => {
  repository();
  const repo = onBranch();
  await installProjectRuntime({ store: "shop" }, BRANCH);
  writeFileSync(join(repo, ".specify", "memory", "constitution.md"), "# Shop Constitution\n");
  writeFileSync(join(repo, ".specify", "scripts", "bash", "common.sh"), "# edited\n");
  await installProjectRuntime({ store: "shop" }, BRANCH);
  expect(readFileSync(join(repo, ".specify", "memory", "constitution.md"), "utf8")).toBe("# Shop Constitution\n");
  expect(readFileSync(join(repo, ".specify", "scripts", "bash", "common.sh"), "utf8")).not.toBe("# edited\n");
});

test("choosing modules installs their extensions and registers their hooks as upstream does", async () => {
  repository();
  const repo = onBranch();
  await chooseModules(["git", "github", "bug", "assess", "agent-context"]);
  await installProjectRuntime({ store: "shop" }, BRANCH);
  for (const id of ["git", "github", "bug", "assess", "agent-context"]) {
    expect(files(join(repo, ".specify", "extensions", id)), id).toEqual(files(join(FIX, "with-extensions", "extensions", id)));
  }
  const ours = parse(readFileSync(join(repo, ".specify", "extensions.yml"), "utf8"));
  const upstream = parse(readFileSync(join(FIX, "with-extensions", "extensions.yml"), "utf8"));
  expect(ours.installed).toEqual(upstream.installed);
  expect(ours.settings).toEqual(upstream.settings);
  const byEvent = (doc: { hooks: Record<string, Array<{ extension: string; command: string }>> }) =>
    Object.fromEntries(Object.entries(doc.hooks).map(([e, list]) => [e, list.map((h) => h).sort((a, b) => `${a.extension}${a.command}`.localeCompare(`${b.extension}${b.command}`))]));
  expect(byEvent(ours)).toEqual(byEvent(upstream));
});

test("a module dropped later is taken out; the user's own hooks stay", async () => {
  repository();
  const repo = onBranch();
  await chooseModules(["git", "bug"]);
  await installProjectRuntime({ store: "shop" }, BRANCH);
  const file = join(repo, ".specify", "extensions.yml");
  const doc = parse(readFileSync(file, "utf8"));
  doc.installed.push("mine");
  doc.hooks.after_tasks = [...(doc.hooks.after_tasks ?? []), { extension: "mine", command: "speckit.mine.go", enabled: true, optional: true, priority: 5, prompt: "Go?", description: "mine", condition: null }];
  writeFileSync(file, (await import("yaml")).stringify(doc));

  await chooseModules(["bug"]);
  await installProjectRuntime({ store: "shop" }, BRANCH);
  const after = parse(readFileSync(file, "utf8"));
  expect(after.installed).toEqual(["bug", "mine"]);
  expect(JSON.stringify(after.hooks)).not.toMatch(/"extension":"git"/);
  expect(after.hooks.after_tasks.some((h: { extension: string }) => h.extension === "mine")).toBe(true);
  expect(existsSync(join(repo, ".specify", "extensions", "git")), "its folder goes with it").toBe(false);
  expect(existsSync(join(repo, ".specify", "extensions", "bug"))).toBe(true);
});
