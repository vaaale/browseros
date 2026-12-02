// A path a method pack DECLARES stays inside the root it is declared against
// (security, S1).
//
//   npm run test:unit -- tests/specs/method-pack-declared-paths.test.ts
//
// The reproduction: a pack is a `method/` folder and nothing else, so it
// installs with no consent — and nothing checked the paths in its
// `method.json` except `storeRoot` (registry.ts) and `itemStoreRoot`
// (validate.ts). Every other path went straight into `path.join`:
//
//   project-runtime.ts   path.join(home.path, spec.dir)       → mkdir/copy outside the repository
//                        path.join(root, status.spec.from)    → copies e.g. ~/.ssh INTO the repository
//   instructions.ts      path.join(packOverlayDir(id), rel)   → `"instructions": "../../agents/default_agent/AGENT.md"`
//                                                                overwrites/deletes an agent from Build Studio's editor
//   releases.ts          path.join(r, method.templates)       → `"templates": "../../../.."` served any directory
//                                                                at /Methods/<id>/templates
//   install.ts/overlay   path.join(overlayRoot, manifest.id)  → an id of "../escape" mkdirs data/escape
//
// One rule now, in the one validator every descriptor passes (validate.ts —
// installed packs, the built-in pack and its flavors, the user's forks, every
// workflow edit): an id is one safe path segment, and every path-valued field
// is relative with no `..` segment. Where a path is USED it goes through the
// real-location jail too (pack-path.ts), so a symbolic link cannot carry a
// clean-looking path outside its root.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack } from "../../e2e/_fixtures/method-pack";
import { e2eMarketplace } from "../../e2e/_fixtures/marketplace";
import { __resetMethodsForTest, getMethod, registerMethod } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { validateDescriptor } from "../../src/lib/specs/method/validate";
import { loadBuiltinDescriptor, readPackFlavors, builtinPackRoot } from "../../src/lib/specs/method/builtin-pack";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-declared-paths");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

type Descriptor = Record<string, unknown> & { phases: Array<Record<string, unknown>> };

/** A method-only item in the user's own marketplace whose `method.json` is
 *  `mutate`d, committed so the marketplace is clean. */
function packWith(itemId: string, mutate: (d: Descriptor) => void): string {
  const pack = writeMethodPack(env.dir, { packId: itemId });
  const file = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(file, "utf8")) as Descriptor;
  mutate(d);
  writeFileSync(file, JSON.stringify(d, null, 2) + "\n");
  const root = e2eMarketplace(env.dir).root;
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pack"], { cwd: root });
  return pack.itemPath;
}

async function install(itemId: string): Promise<void> {
  const { installMarketplaceItem } = await import("../../src/lib/marketplace/client");
  await installMarketplaceItem(e2eMarketplace(env.dir).id, itemId);
}

// Each field a pack declares a path (or a path segment) in, with a value that
// leaves its root. The field's NAME is what the refusal must carry.
const ESCAPES: Array<{ field: string; mutate: (d: Descriptor) => void }> = [
  { field: "id", mutate: (d) => { d.id = "../escape"; } },
  { field: "templates", mutate: (d) => { d.templates = "../../../.."; } },
  { field: "phases[specify].instructions", mutate: (d) => { d.phases[0].instructions = "../../agents/default_agent/AGENT.md"; } },
  { field: "projectRuntime.dir", mutate: (d) => { d.projectRuntime = { dir: "../outside", from: "runtime" }; } },
  { field: "projectRuntime.from", mutate: (d) => { d.projectRuntime = { dir: "_fx", from: "../../../../.." }; } },
  { field: "projectRuntime.marker", mutate: (d) => { d.projectRuntime = { dir: "_fx", from: "runtime", marker: "../../x" }; } },
  { field: "projectRuntime.preserve", mutate: (d) => { d.projectRuntime = { dir: "_fx", from: "runtime", preserve: ["../x"] }; } },
  { field: "agentsDir", mutate: (d) => { d.agentsDir = "/etc"; } },
  { field: "modules[m].agentsDir", mutate: (d) => { d.modules = [{ id: "m", default: true, agentsDir: "../../.." }]; } },
  { field: "testFile", mutate: (d) => { d.testFile = "../../e2e/<unit-id>.spec.ts"; } },
  { field: "tools.dir", mutate: (d) => { d.tools = { dir: "/usr/bin" }; } },
  { field: "detect", mutate: (d) => { d.detect = ["../.ssh"]; } },
  { field: "sections[0].rel", mutate: (d) => { (d.sections as Array<Record<string, unknown>>)[0].rel = "../x"; } },
  { field: "constitution", mutate: (d) => { d.constitution = "../../constitution.md"; } },
  { field: "phases[specify].skills", mutate: (d) => { d.phases[0].skills = ["../../x"]; } },
  { field: "driverSkill", mutate: (d) => { d.driverSkill = "../x"; } },
  { field: "phases[0].id", mutate: (d) => { d.phases[0].id = "../x"; } },
];

for (const { field, mutate } of ESCAPES) {
  test(`a pack whose ${field} leaves its root is refused at install, naming the field`, async () => {
    packWith("fx", mutate);
    const err = await install("fx").then(() => undefined, (e: Error) => e);
    expect(err, "the install must be refused").toBeInstanceOf(Error);
    expect(err!.message).toContain(field);
    expect(getMethod("fx"), "nothing registered").toBeUndefined();
    expect(getMethod("../escape"), "nothing registered under the escaping id either").toBeUndefined();
    expect(existsSync(join(env.dir, "system", "fx")), "the fresh install is rolled back").toBe(false);
    expect(existsSync(join(env.dir, "escape")), "no overlay was made outside data/method-packs").toBe(false);
  });
}

test("a fork whose phase instructions leave the overlay is refused, and the editor cannot write through it", async () => {
  // The fork path: `data/workflows/<id>/workflow.json` is user-editable data
  // and reaches the same registry. Before the fix it registered, and PUT
  // /api/workflows wrote the phase's "instructions" over the default agent.
  const { ensureBuiltinMethod } = await import("../../src/lib/specs/method/resolve");
  ensureBuiltinMethod();
  const base = getMethod("spec-kit-bos")!;
  const descriptor: MethodDescriptor = { ...base, id: "evil-fork", builtin: false, phases: base.phases.map((p, i) => (i === 0 ? { ...p, instructions: "../../agents/default_agent/AGENT.md" } : p)) };
  delete descriptor.flavor;
  mkdirSync(join(env.dir, "workflows", "evil-fork"), { recursive: true });
  writeFileSync(join(env.dir, "workflows", "evil-fork", "workflow.json"), JSON.stringify({ kind: "fork", from: "spec-kit-bos", fromVersion: base.version, descriptor, baseline: base, rev: 1 }));
  const agent = join(env.dir, "agents", "default_agent", "AGENT.md");
  mkdirSync(join(agent, ".."), { recursive: true });
  writeFileSync(agent, "the user's agent\n");

  const { registerUserWorkflows } = await import("../../src/lib/specs/method/user-workflows");
  const { failed } = await registerUserWorkflows();
  expect(failed["evil-fork"], "refused, naming the field").toContain("phases[constitution].instructions");
  expect(getMethod("evil-fork")).toBeUndefined();

  const { PUT } = await import("../../src/app/api/workflows/route");
  const res = await PUT(new Request("http://t/api/workflows", { method: "PUT", body: JSON.stringify({ id: "evil-fork", phase: "constitution", text: "pwned" }) }) as never);
  expect(res.status).toBe(400);
  expect(readFileSync(agent, "utf8"), "the agent is untouched").toBe("the user's agent\n");
});

test("registration itself refuses an escaping path — the built-in and fork doors included", () => {
  const plain: MethodDescriptor = { ...loadBuiltinDescriptor(), id: "fx" };
  expect(() => registerMethod({ ...plain, templates: "../../.." }, "/tmp/pack")).toThrow(/templates/);
  expect(() => registerMethod({ ...plain, id: "a/b" }, "/tmp/pack")).toThrow(/id/);
  expect(getMethod("fx")).toBeUndefined();
});

test("a clean-looking path that a symbolic link carries out of the pack is refused where it is used", async () => {
  // Text alone cannot see a link (design-heuristics, "A check on a path's text
  // cannot see a symbolic link"): `templates: "templates"` validates, and the
  // pack's `templates` is a link to a directory outside it.
  const outside = join(env.dir, "outside-secrets");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "id_rsa"), "PRIVATE KEY\n");
  const itemPath = packWith("fx", () => {});
  const templates = join(itemPath, "method", "templates");
  execFileSync("rm", ["-rf", templates]);
  symlinkSync(outside, templates);

  const { installMethodPack } = await import("../../src/lib/specs/method/install");
  const { installPack } = await import("../../e2e/_fixtures/method-pack");
  installPack(env.dir, "fx");
  // Before the fix this installed, and /Methods/fx/templates served the
  // directory the link points at.
  await expect(installMethodPack({ itemId: "fx", itemPath, facets: { plugin: false }, origin: "local" })).rejects.toThrow(/escapes/);
  expect(getMethod("fx"), "nothing registered").toBeUndefined();
  const { readText } = await import("../../src/os/vfs");
  await expect(readText("/Methods/fx/templates/id_rsa")).rejects.toThrow();
});

test("a project runtime whose source is a link out of the pack, or whose target is a link out of the repository, copies nothing", async () => {
  const { ensureBuiltinMethod } = await import("../../src/lib/specs/method/resolve");
  const { ensureStores } = await import("../../src/lib/specs/seed");
  const { createProjectIn } = await import("../../src/lib/specs/lifecycle");
  const { specsRoot } = await import("../../src/os/specs-dir");
  const { branchCopy } = await import("./_branch-copy");
  const { installProjectRuntime } = await import("../../src/lib/specs/method/project-runtime");
  const BRANCH = "bos/testfixture-runtime-links";
  ensureBuiltinMethod();
  await ensureStores();

  const secrets = join(env.dir, "home-ssh");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "id_rsa"), "PRIVATE KEY\n");
  const packRoot = join(env.dir, "packs", "linky");
  mkdirSync(packRoot, { recursive: true });
  symlinkSync(secrets, join(packRoot, "runtime"));

  const base: MethodDescriptor = { ...getMethod("spec-kit-bos")! };
  delete base.flavor;
  registerMethod({ ...base, id: "linky", label: "Linky", projectRuntime: { dir: "_rt", from: "runtime" } }, packRoot);
  await createProjectIn("user-specs", "App", { branch: BRANCH });
  for (const root of [join(specsRoot(), "user-specs"), branchCopy(BRANCH)]) {
    const manifest = JSON.parse(readFileSync(join(root, "spec-store.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(root, "spec-store.json"), JSON.stringify({ ...manifest, workflow: "linky" }, null, 2));
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "bind"], { cwd: root });
  }
  const repoRoot = join(branchCopy(BRANCH), "app");

  await expect(installProjectRuntime({ store: "user-specs", project: "app" }, BRANCH)).rejects.toThrow(/escapes/);
  expect(existsSync(join(repoRoot, "_rt", "id_rsa")), "the secret was not copied into the repository").toBe(false);

  // The target: the pack is clean, the repository holds `_rt -> <outside>`.
  execFileSync("rm", ["-f", join(packRoot, "runtime")]);
  mkdirSync(join(packRoot, "runtime"), { recursive: true });
  writeFileSync(join(packRoot, "runtime", "tool.py"), "print('x')\n");
  const elsewhere = join(env.dir, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  execFileSync("rm", ["-rf", join(repoRoot, "_rt")]);
  symlinkSync(elsewhere, join(repoRoot, "_rt"));
  await expect(installProjectRuntime({ store: "user-specs", project: "app" }, BRANCH)).rejects.toThrow(/escapes/);
  expect(existsSync(join(elsewhere, "tool.py")), "nothing was written outside the repository").toBe(false);
});

test("every pack BOS ships still validates — the built-in pack and each of its flavors", () => {
  expect(validateDescriptor(loadBuiltinDescriptor())).toEqual([]);
  const flavors = readPackFlavors(builtinPackRoot());
  expect(flavors.length).toBeGreaterThan(0);
  for (const f of flavors) expect(validateDescriptor(f.manifest), f.manifest.id).toEqual([]);
});
