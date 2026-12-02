// The /api/methods/* routes run on the CONVERSATION's feature branch, which the
// server resolves — never on a branch the request names (005 FR-012, 038
// FR-014; the same rule as tests/specs/server-resolves-feature-branch.test.ts).
//
// REPRODUCTION (read on `claude`, 2026-11-29): setup, modules, releases,
// customize and home-workflows took `branch` from the request body (setup,
// home-workflows, people and topology also from `?branch=`), and installed or
// refreshed a method's runtime — files written with `fs` into a repository — on
// whatever branch it named:
//
//   POST /api/methods/setup { pack, op: "install-runtime", store, project, branch }
//     → installProjectRuntime(home, branch)
//
// Driven through the route handlers; no Supervisor, so a branch's copy of
// user-specs is a worktree of it (tests/specs/_branch-copy.ts) and "which branch
// did it land on" is a directory.
//
//   npm run test:unit -- tests/specs/methods-routes-resolve-branch.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { installProjectRuntime } from "../../src/lib/specs/method/project-runtime";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { GET as getSetupRoute, POST as postSetupRoute } from "../../src/app/api/methods/setup/route";
import { stubConversationBranch, type ConversationBranchStub } from "./_conversation-branch";
import { branchCopy } from "./_branch-copy";

/** The conversation's branch. */
const OURS = "bos/testfixture-methods-conv";
/** A branch the request names. */
const NAMED = "bos/testfixture-methods-named";
const APP = { store: "user-specs", project: "app" };

let env: ReturnType<typeof useTestDataDir>;
let conv: ConversationBranchStub;
test.beforeEach(async () => {
  env = useTestDataDir("methods-routes-branch");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }], projectRuntime: true });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  await ensureStores();
  // The Project and its binding on base (a fixture commit); both branches are
  // cut from it.
  const base = join(specsRoot(), "user-specs");
  mkdirSync(join(base, "app"), { recursive: true });
  writeFileSync(join(base, "app", "project.json"), '{ "label": "App" }\n');
  writeFileSync(join(base, "spec-store.json"), JSON.stringify({ label: "User specs", owner: "user", writable: true, requiresPromote: false, method: "fx" }));
  execFileSync("git", ["add", "-A"], { cwd: base });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture"], { cwd: base });
  conv = stubConversationBranch("conv-methods-routes");
  conv.set(OURS);
});
test.afterEach(async () => {
  conv.restore();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

const runtimeOn = (branch: string) => join(branchCopy(branch), "app", "_fx");

test("install-runtime installs on the conversation's branch — a branch named in the body is not one", async () => {
  const post = (body: Record<string, unknown>) =>
    postSetupRoute(new NextRequest("http://bos.test/api/methods/setup", { method: "POST", body: JSON.stringify({ pack: "fx", op: "install-runtime", ...APP, ...body }) }));

  const named = await post({ branch: NAMED });
  expect(named.status, "no conversation: no branch").toBe(409);
  expect(String((await named.json()).blocked)).toMatch(/feature branch/);
  expect(existsSync(runtimeOn(NAMED)), "nothing installed on the named branch").toBe(false);

  const ours = await post({ conversationId: conv.id, branch: NAMED });
  expect(ours.status, JSON.stringify(await ours.clone().json())).toBe(200);
  expect(existsSync(join(runtimeOn(OURS), "scripts", "tool.py"))).toBe(true);
  expect(existsSync(runtimeOn(NAMED))).toBe(false);
});

test("setup's homes are read on the conversation's branch — ?branch= names nothing", async () => {
  // Installed on NAMED only.
  await installProjectRuntime(APP, NAMED);
  const homes = async (query: string) =>
    ((await (await getSetupRoute(new NextRequest(`http://bos.test/api/methods/setup?pack=fx${query}`))).json()) as { homes: Array<{ project?: string; installed: boolean }> }).homes;

  expect((await homes(`&branch=${encodeURIComponent(NAMED)}`)).find((h) => h.project === "app")?.installed, "a named branch is not read").toBe(false);
  conv.set(NAMED);
  expect((await homes(`&conversationId=${conv.id}`)).find((h) => h.project === "app")?.installed, "the conversation's branch is").toBe(true);
});
