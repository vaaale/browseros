// Vanilla spec-kit in a registered repository (090 FR-004, D2 for repositories).
//
//   npm run test:unit -- tests/specs/speckit-vanilla-repo.test.ts
//
// A repository is laid out as upstream lays it out: `specs/NNN-…/` and
// `.specify/` side by side at the root. BOS's spec-kit kept a repository's
// store at `specs/` with units in Project folders under it — a layout of BOS's,
// not upstream's — so a vanilla repository listed nothing. The store is now the
// repository root and `specs` its section (as 087 gave OpenSpec), which puts
// the constitution (`.specify/memory/constitution.md`) inside the store: the
// repository's own, not the read-only system store's the BOS pipeline reads (D2).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { registerRepository } from "../../src/lib/specs/repositories";
import { listSpecifications } from "../../src/lib/specs/pipeline";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("speckit-vanilla-repo");
  __resetMethodsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

async function repo(constitution?: string): Promise<string> {
  const r = await registerRepository({ id: "shop", kind: "arbitrary", workflow: "spec-kit" });
  mkdirSync(join(r.repoRoot, "specs", "001-search"), { recursive: true });
  writeFileSync(join(r.repoRoot, "specs", "001-search", "spec.md"), "# Search\n");
  if (constitution !== undefined) {
    mkdirSync(join(r.repoRoot, ".specify", "memory"), { recursive: true });
    writeFileSync(join(r.repoRoot, ".specify", "memory", "constitution.md"), constitution);
  }
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: r.repoRoot });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], { cwd: r.repoRoot });
  return r.repoRoot;
}

async function phases(): Promise<Record<string, string>> {
  const all = await listSpecifications();
  const unit = all.find((s) => s.path === "shop/specs/001-search");
  expect(unit, `the repository's feature is listed, among ${all.map((s) => s.path).join(", ")}`).toBeDefined();
  return Object.fromEntries(unit!.phases.map((p) => [p.id, p.state]));
}

test("a repository's units show upstream's nine phases", async () => {
  await repo();
  expect(Object.keys(await phases())).toEqual(["constitution", "specify", "clarify", "checklist", "plan", "tasks", "analyze", "implement", "converge"]);
});

test("its constitution is the repository's own .specify/memory/constitution.md", async () => {
  await repo("# Shop Constitution\n\n## Principles\n- Test first.\n");
  expect((await phases()).constitution).toBe("done");
});

test("an unfilled template, or none, leaves the constitution pending", async () => {
  await repo("# [PROJECT_NAME] Constitution\n");
  expect((await phases()).constitution).toBe("pending");
  __resetMethodsForTest();
});

test("no runtime at all: pending, not an error", async () => {
  await repo();
  const p = await phases();
  expect(p.constitution).toBe("pending");
  expect(p.specify).toBe("done");
  expect(p.plan).toBe("pending");
});
