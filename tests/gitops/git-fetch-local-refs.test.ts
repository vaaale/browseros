// git_fetch reports the branches a fetch brought — and asks the remote nothing
// beyond the authenticated fetch itself (spec 058 design §3.6, ADR-12, row 13).
//
//   npm run test:unit -- tests/gitops/git-fetch-local-refs.test.ts
//
// The tool snapshotted the REMOTE's heads with `git ls-remote` before and
// after fetching. A fetch does not change the remote, so the two snapshots
// were the same and "new / updated / deleted branches" was always empty. And
// ls-remote ran without the fetch's credentials: on a private remote it failed,
// and its failure was swallowed as "no branches". The snapshot is now the
// LOCAL remote-tracking refs, which the fetch does change.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { gitFetchTools } from "../../src/lib/assistant/tools/server/git-fetch";
import type { ToolContext } from "../../src/lib/assistant/tools";

const ctx = { signal: new AbortController().signal, conversationId: "c-test", agentId: "assistant", runId: "r", onEvent: () => {}, elicit: async () => "" } as unknown as ToolContext;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

let env: ReturnType<typeof useTestDataDir>;
let dir: string;
test.beforeEach(() => {
  env = useTestDataDir("git-fetch-local-refs");
  dir = mkdtempSync(path.join(tmpdir(), "bos-058-fetch-"));
});
test.afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await env.cleanup();
});

function cloned(): { origin: string; repo: string } {
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(path.join(origin, "f.txt"), "base\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "base");
  git(origin, "branch", "doomed");
  const repo = path.join(dir, "repo");
  git(dir, "clone", "-q", origin, repo);
  return { origin, repo };
}

async function fetchTool(repo: string): Promise<{ status: string; updates: { newBranches: string[]; updatedBranches: string[]; deletedBranches: string[] }[] }> {
  const out = await gitFetchTools().git_fetch.execute!({ repoPath: repo, remote: "origin" }, ctx);
  return JSON.parse(String(out));
}

test("the branches a fetch brings are reported: new, updated and deleted", async () => {
  const { origin, repo } = cloned();
  git(origin, "branch", "feature-x");
  writeFileSync(path.join(origin, "f.txt"), "newer\n");
  git(origin, "commit", "-qam", "newer");
  git(origin, "branch", "-D", "doomed");
  const result = await fetchTool(repo);
  expect(result.status).toBe("success");
  // A fetch without --prune keeps a deleted branch's tracking ref: not reported deleted.
  expect(result.updates[0]).toEqual({ newBranches: ["feature-x"], updatedBranches: ["main"], deletedBranches: [] });
});

test("nothing but the fetch talks to the remote: no unauthenticated ls-remote", async () => {
  const { origin, repo } = cloned();
  git(origin, "branch", "feature-y");
  const shim = path.join(dir, "shim");
  mkdirSync(shim);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(shim, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "ls-remote" ] && { echo "fatal: refused: no credentials" >&2; exit 128; }; done\nexec ${realGit} "$@"\n`);
  chmodSync(path.join(shim, "git"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${shim}:${before}`;
  try {
    const result = await fetchTool(repo);
    expect(result.status).toBe("success");
    expect(result.updates[0].newBranches).toEqual(["feature-y"]);
  } finally {
    process.env.PATH = before;
  }
});
