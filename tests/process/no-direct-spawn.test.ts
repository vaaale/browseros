// The product's process-starting paths start nothing from the calling process
// (spec 058 FR-001/FR-007, US1-AS1, design §8 row 11).
//
//   npm run test:unit -- tests/process/no-direct-spawn.test.ts
//
// Every ASYNC Node API that starts a child — spawn, execFile, exec, fork — goes
// through ChildProcess.prototype.spawn in the process that calls it. The sync
// ones (spawnSync, execFileSync, execSync) do not, and are not counted here:
// lint refuses node:child_process anywhere in src/ outside src/lib/process
// (bos-lint/no-direct-child-process). Counted
// here in this worker, with the helper already running (its own start is the
// one fork the module makes), each path below must count 0: what it runs, the
// helper runs. A path that forks the server again is a ~250 ms stall of BOS's
// event loop per call, which is the whole defect this spec removes.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { execFile } from "../../src/lib/process";
import { runGitCommand } from "../../src/lib/gitops/git-ops";
import { commitAll, ensureRepo } from "../../src/lib/gitfs/store";
import { readFileAtBranch } from "../../src/lib/specs/store-git";
import { specTree } from "../../src/lib/specs/pipeline";
import { specsRoot } from "../../src/os/specs-dir";
import { detectDataFsCapabilities } from "../../src/lib/datafs/probe";
import { writeNamespace } from "../../src/lib/config/store";
import { runCommand, NAMESPACE as RUN_COMMAND } from "../../src/lib/system/run-command";
import { connectMcpClient } from "../../src/lib/mcp/client";
import { gitFetchTools } from "../../src/lib/assistant/tools/server/git-fetch";
import type { ToolContext } from "../../src/lib/assistant/tools";

const ctx = { signal: new AbortController().signal, conversationId: "c", agentId: "a", runId: "r", onEvent: () => {}, elicit: async () => "" } as unknown as ToolContext;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** Spawns made from THIS process while `body` runs. */
async function spawnsDuring(body: () => Promise<unknown>): Promise<string[]> {
  const original = ChildProcess.prototype.spawn;
  const seen: string[] = [];
  ChildProcess.prototype.spawn = function (this: ChildProcess, options: { file?: string; args?: string[] }) {
    seen.push([options.file, ...(options.args ?? []).slice(1)].join(" "));
    return original.call(this, options as never);
  } as typeof original;
  try {
    await body();
  } finally {
    ChildProcess.prototype.spawn = original;
  }
  return seen;
}

test("git, gitfs, spec-store reads, Build Studio's tree, the DataFS probe, run_command, MCP stdio and git_fetch spawn nothing here", async () => {
  test.setTimeout(60_000);
  const { dir, cleanup } = useTestDataDir("no-direct-spawn");
  const scratch = mkdtempSync(path.join(tmpdir(), "bos-058-nospawn-"));
  try {
    // The fixtures are made BEFORE counting, with the worker's own git.
    const repo = path.join(scratch, "repo");
    await ensureRepo(repo);
    git(repo, "checkout", "-q", "-b", "bos/testfixture-nospawn");
    writeFileSync(path.join(repo, "a.md"), "on the branch\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a");
    const origin = path.join(scratch, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(path.join(origin, "f.txt"), "x\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "x");
    const clone = path.join(scratch, "clone");
    git(scratch, "clone", "-q", origin, clone);
    git(origin, "branch", "feature-z");
    await writeNamespace(RUN_COMMAND, {
      enabled: true,
      backend: "local",
      vfsMounts: [{ vfsPath: "/workspace", containerPath: path.join(dir, "no-link"), mode: "rw", enabled: false }],
    });
    // Build Studio's tree for a store with a draft branch: 3.5 s before 058,
    // one fork of the server per git question (SC-002). Seeded, and the draft
    // made, before counting.
    await specTree();
    const userSpecs = path.join(specsRoot(), "user-specs");
    const specsBase = git(userSpecs, "symbolic-ref", "--short", "HEAD");
    git(userSpecs, "checkout", "-q", "-b", "bos/testfixture-nospawn-tree");
    mkdirSync(path.join(userSpecs, "proj", "001-draft"), { recursive: true });
    writeFileSync(path.join(userSpecs, "proj", "001-draft", "spec.md"), "# Draft\n");
    git(userSpecs, "add", "-A");
    git(userSpecs, "commit", "-q", "-m", "draft");
    git(userSpecs, "checkout", "-q", specsBase);
    await execFile("true", []); // the helper is running; its start is not counted

    const paths: Record<string, () => Promise<unknown>> = {
      runGitCommand: () => runGitCommand(["status", "--porcelain"], { cwd: repo }),
      commitAll: async () => {
        writeFileSync(path.join(repo, "b.md"), "more\n");
        await commitAll(repo, "b");
      },
      readFileAtBranch: () => readFileAtBranch(repo, "bos/testfixture-nospawn", "a.md"),
      specTree: async () => {
        const nodes = await specTree();
        const flat = (ns: typeof nodes): typeof nodes => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
        expect(flat(nodes).some((n) => n.path === "user-specs/proj/001-draft/spec.md"), "the tree shows the draft").toBe(true);
      },
      probeDataFs: () => detectDataFsCapabilities(true),
      runCommand: () => runCommand({ command: "echo hi", sessionKey: "nospawn:a" }),
      connectMcpClient: async () => {
        const client = await connectMcpClient({ name: "fixture", transport: "stdio", command: process.execPath, args: [path.join(__dirname, "..", "mcp", "_stdio-fixture-server.mjs")] } as never);
        await client.listTools();
        await client.close();
      },
      git_fetch: () => gitFetchTools().git_fetch.execute!({ repoPath: clone, remote: "origin" }, ctx),
    };
    const spawned: Record<string, string[]> = {};
    for (const [name, run] of Object.entries(paths)) spawned[name] = await spawnsDuring(run);
    expect(spawned).toEqual(Object.fromEntries(Object.keys(paths).map((name) => [name, []])));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await cleanup();
  }
});
