// A method's workflow per home, from the home's own files (084 FR-001).
//
//   npm run test:unit -- tests/specs/method-descriptor-per-home.test.ts
//
// OpenSpec's artifacts and their order come from the schema a REPOSITORY
// resolves (`openspec/config.yaml` `schema:`, then `openspec/schemas/<name>/`),
// not from the pack. BOS evaluated every change against the pack's
// hand-written phases, so a repository whose schema adds an artifact showed
// phases `openspec status` does not report. A method source may now supply the
// descriptor for a home; `methodFor` — the one resolution — applies it, and
// refuses a result that is not the same method or is not sound.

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
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import { registerRepository } from "../../src/lib/specs/repositories";
import { listSpecifications, methodForStore } from "../../src/lib/specs/pipeline";
import { ensureStores } from "../../src/lib/specs/seed";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-descriptor-per-home");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function install(): Promise<void> {
  const pack = writeMethodPack(env.dir, { packId: "fx", storeRoot: "openspec", projectRuntime: true });
  const file = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  d.projectRuntime = { ...d.projectRuntime, dir: "openspec", marker: "config.yaml" };
  // A repository is one project: its units live in a named section, as OpenSpec's `changes/`.
  d.sections = [{ rel: "changes", kind: "active", leafMarker: "spec.md", numbering: "none" }];
  writeFileSync(file, JSON.stringify(d, null, 2));
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
}

/** A repository whose config names a schema with one more artifact. */
async function repository(schema: string): Promise<string> {
  const repo = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "fx" });
  mkdirSync(join(repo.repoRoot, "openspec", "changes", "search"), { recursive: true });
  writeFileSync(join(repo.repoRoot, "openspec", "config.yaml"), `schema: ${schema}\n`);
  writeFileSync(join(repo.repoRoot, "openspec", "changes", "search", "spec.md"), "# Search\n");
  const git = (args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo.repoRoot });
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "a change"]);
  return repo.repoRoot;
}

type Seen = { projectRoot?: string; runtimeDir?: string; roots?: string[]; calls: number };
function source(seen: Seen, derive: (base: MethodDescriptor, config: string) => MethodDescriptor): MethodSource {
  return {
    check: async () => ({ latest: "0" }),
    stage: async () => ({}),
    descriptorFor: async ({ base, projectRoot, runtimeDir, roots }) => {
      Object.assign(seen, { projectRoot, runtimeDir, roots, calls: seen.calls + 1 });
      return derive(base, readFileSync(join(runtimeDir!, "config.yaml"), "utf8"));
    },
  };
}
const withResearch = (base: MethodDescriptor, config: string): MethodDescriptor =>
  config.includes("with-research")
    ? {
        ...base,
        phases: [
          ...base.phases,
          { id: "research", label: "Research", requires: ["specify"], rules: [{ when: { kind: "exists", file: { rel: "research.md" } }, then: "done" }] },
        ],
      }
    : base;

test("a home's own workflow decides its units' phases", async () => {
  await install();
  const seen: Seen = { calls: 0 };
  registerMethodSource("fx", source(seen, withResearch));
  const repo = await repository("with-research");
  const all = await listSpecifications();
  const unit = all.find((s) => s.path === "shop/changes/search");
  expect(unit, `the change is discovered among ${all.map((s) => s.path).join(", ")}`).toBeDefined();
  const phases = Object.fromEntries((unit!.phases ?? []).map((p) => [p.id, p.state]));
  expect(phases.specify).toBe("done");
  expect(phases.research, "the repository's schema adds it").toBe("pending");
  expect(seen.projectRoot).toBe(repo);
  expect(seen.runtimeDir).toBe(join(repo, "openspec"));
  expect(seen.roots?.length).toBeGreaterThan(0);
});

test("a home on the method's own workflow shows the pack's phases", async () => {
  await install();
  registerMethodSource("fx", source({ calls: 0 }, withResearch));
  await repository("spec-driven");
  const unit = (await listSpecifications()).find((s) => s.path === "shop/changes/search");
  expect((unit!.phases ?? []).map((p) => p.id)).toEqual(["specify"]);
});

test("a derived descriptor that is not sound fails that store alone, naming why", async () => {
  await install();
  registerMethodSource(
    "fx",
    source({ calls: 0 }, (base) => ({ ...base, phases: [...base.phases, { id: "tasks", label: "Tasks", requires: ["nope"], rules: [] }] })),
  );
  await repository("broken");
  await expect(methodForStore("shop")).rejects.toThrow(/nope/);
  await ensureStores();
  expect((await methodForStore("user-specs")).id, "another store resolves (spec-kit's BOS flavor, 090)").toBe("spec-kit-bos");
});

test("a source cannot hand back another method", async () => {
  await install();
  registerMethodSource("fx", source({ calls: 0 }, (base) => ({ ...base, id: "spec-kit" })));
  await repository("x");
  await expect(methodForStore("shop")).rejects.toThrow(/fx.*spec-kit|spec-kit.*fx/);
});

test("a store with no home of its own gets the pack's descriptor; the source is not asked", async () => {
  await install();
  const seen: Seen = { calls: 0 };
  registerMethodSource("fx", source(seen, withResearch));
  await ensureStores();
  expect((await methodForStore("user-specs")).id, "spec-kit's BOS flavor (090)").toBe("spec-kit-bos");
  expect(seen.calls).toBe(0);
});
