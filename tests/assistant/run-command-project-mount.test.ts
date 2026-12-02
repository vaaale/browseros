// BMAD's scripts reach the Project they work in (079 FR-006, FR-007).
//
//   npm run test:unit -- tests/assistant/run-command-project-mount.test.ts
//
// Before 079 run_command's sandbox mounted only Files folders (/workspace and
// whatever Settings → Command Execution adds), so the driver's "`uv run …` is
// run_command in that repository" could not be followed: memlog.py and
// resolve_config.py never reached `{project-root}/_bmad/`, and nothing told a
// run where `{project-root}` was. Now the run's work context names a home; the
// sandbox mounts it at the SAME absolute path, read-write only when the store's
// write gate passes on the conversation's branch, and the methods block says
// where it is.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { NAMESPACE } from "../../src/lib/system/run-command";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { setMethodBinding } from "../../src/lib/specs/method/binding";
import { setConversationWorkContext } from "../../src/lib/agent/work-context";
import { setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import { buildMethodsBlock, selectRunSkills } from "../../src/lib/agent/skills/run-skills";
import type { ToolContext } from "../../src/lib/assistant/tools";
import { branchCopy } from "../specs/_branch-copy";

test.describe.configure({ mode: "serial" });

const BRANCH = "bos/testfixture-project-mount";
const MOUNTS = [{ vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true }];

let env: ReturnType<typeof useTestDataDir>;
let restorePath: () => void;
let dockerLog: string;

test.beforeEach(() => {
  env = useTestDataDir("run-command-project-mount");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  // A docker that runs nothing but records every call and answers like docker.
  const bin = join(env.dir, "bin");
  dockerLog = join(env.dir, "docker.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(dockerLog, "");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(dockerLog)}
case "$1" in
  version) echo 27.0.0 ;;
  rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;;
  run) echo cafe ;;
  inspect) echo true ;;
  exec) echo ran ;;
esac
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  restorePath = () => {
    process.env.PATH = path;
  };
});
test.afterEach(async () => {
  restorePath();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function setup(): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }], projectRuntime: true });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  await ensureStores();
  // The Projects and the binding on BASE (a fixture commit), so a run with no
  // branch has them too; BRANCH is cut from it by the binding below, which
  // installs the runtime there.
  const base = join(specsRoot(), "user-specs");
  for (const [id, label] of [["checkout", "Checkout"], ["billing", "Billing"]]) {
    mkdirSync(join(base, id), { recursive: true });
    writeFileSync(join(base, id, "project.json"), JSON.stringify({ label }) + "\n");
  }
  const manifest = join(base, "spec-store.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), method: "fx" }, null, 2));
  execFileSync("git", ["add", "-A"], { cwd: base });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture: two Projects, bound to fx"], { cwd: base });
  await setMethodBinding({ storeId: "user-specs", methodId: "fx", branch: BRANCH });
  await writeNamespace(NAMESPACE, { enabled: true, backend: "docker", vfsMounts: MOUNTS });
  return join(specsRoot(), "user-specs");
}

async function conversation(id: string, project: string, branch?: string): Promise<void> {
  await setConversationWorkContext(id, { store: "user-specs", project }, { createWith: { agentId: "mount-test" } });
  await setConversationActiveFeatureBranch(id, branch);
}

function ctx(conversationId: string): ToolContext {
  return { signal: new AbortController().signal, conversationId, agentId: "mount-test", runId: `run-${conversationId}`, onEvent: () => undefined } as ToolContext;
}

async function runCommandTool(conversationId: string): Promise<string> {
  const { runCommandTools } = await import("../../src/lib/assistant/tools/server/run-command");
  const out = await runCommandTools().run_command.execute!({ command: "echo hi" }, ctx(conversationId));
  return typeof out === "string" ? out : out.text;
}

/** user-specs' copy on BRANCH. */
const onBranch = () => branchCopy(BRANCH);

const runs = () => readFileSync(dockerLog, "utf8").split("\n").filter((l) => l.startsWith("run "));

test("the run's Project is mounted at its own path, read-write on a feature branch", async () => {
  await setup();
  await conversation("mount-rw", "checkout", BRANCH);
  await runCommandTool("mount-rw");
  // On the branch: the branch's copy of the store (no Supervisor: a worktree
  // of it on the branch), where its writes land — never the base checkout.
  const home = join(onBranch(), "checkout");
  expect(runs().at(-1)).toContain(`-v ${home}:${home}:rw`);
});

test("without a feature branch the store's gate refuses writes: the Project is mounted read-only", async () => {
  const userSpecs = await setup();
  await conversation("mount-ro", "checkout");
  await runCommandTool("mount-ro");
  const home = join(userSpecs, "checkout");
  expect(runs().at(-1)).toContain(`-v ${home}:${home}:ro`);
});

test("moving to another Project gives the sandbox that Project, not the last one", async () => {
  await setup();
  const userSpecs = onBranch();
  await conversation("mount-move", "checkout", BRANCH);
  await runCommandTool("mount-move");
  await conversation("mount-move", "billing", BRANCH);
  await runCommandTool("mount-move");
  const last = runs().at(-1)!;
  expect(last).toContain(`${join(userSpecs, "billing")}:${join(userSpecs, "billing")}:rw`);
  expect(last).not.toContain(join(userSpecs, "checkout"));
});

test("the methods block says where {project-root} is for this work", async () => {
  await setup();
  const userSpecs = onBranch();
  await conversation("mount-block", "checkout", BRANCH);
  const block = buildMethodsBlock(await selectRunSkills({ agentId: "mount-test", conversationId: "mount-block" }));
  expect(block).toContain(`{project-root} for this work is ${join(userSpecs, "checkout")}`);
  expect(block).toMatch(/read-write/);
});
