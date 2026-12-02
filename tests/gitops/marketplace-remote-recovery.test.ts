import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir as createTestDataDir } from "../services/_test-env";
import { pullRemote, pushRemote, type RemoteConflictChoice } from "../../src/lib/gitops/remote-sync";
import { _setConflictRunStarterForTests } from "../../src/lib/gitops/reconcile";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
function setup(diverged = true) {
  const env = createTestDataDir("marketplace-remote-recovery");
  const bare = join(env.dir, "origin.git");
  const repo = join(env.dir, "user-marketplaces", "mine");
  const other = join(env.dir, "other");
  git(env.dir, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(join(env.dir, "user-marketplaces"));
  git(env.dir, "clone", "-q", bare, repo);
  writeFileSync(join(repo, "shared.md"), "original\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base"); git(repo, "push", "-q", "origin", "main");
  git(env.dir, "clone", "-q", bare, other);
  git(repo, "branch", "-m", "master");
  writeFileSync(join(other, "shared.md"), "remote\n");
  writeFileSync(join(other, "history.md"), "published history\n");
  git(other, "add", "."); git(other, "commit", "-qm", "upstream"); git(other, "push", "-q", "origin", "main");
  if (diverged) {
    writeFileSync(join(repo, "shared.md"), "local\n");
    writeFileSync(join(repo, "local.md"), "keep local additions\n");
    git(repo, "add", "."); git(repo, "commit", "-qm", "local");
  }
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "git-remotes.json"), JSON.stringify([
    { name: "origin", url: bare, provider: "generic", authType: "token", autoPush: false, filesystem: "mine", defaultBranch: "main" },
  ]));
  return { env, repo, bare, other, target: { repoPath: repo, fsId: "mine" } };
}

test("a conflicting Pull waits for a choice; preferring theirs keeps local commits and unrelated changes", async () => {
  const { env, repo, target } = setup();
  try {
    const ours = git(repo, "rev-parse", "HEAD");
    const result = await pullRemote(target, "origin");
    expect(result.body).toMatchObject({ merged: false, conflict: { ours, theirs: git(repo, "rev-parse", "origin/main") } });
    expect(result.body.sessionId).toBeUndefined();
    expect(git(repo, "rev-parse", "HEAD")).toBe(ours);
    const resolved = await pullRemote(target, "origin", { ...result.body.conflict as Omit<RemoteConflictChoice, "choice">, choice: "theirs" });
    expect(resolved.body).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "shared.md"), "utf8")).toBe("remote\n");
    expect(readFileSync(join(repo, "local.md"), "utf8")).toBe("keep local additions\n");
    expect(git(repo, "rev-list", "--parents", "-1", "HEAD").split(" ")).toHaveLength(3);
  } finally { await env.cleanup(); }
});

test("untracked files block Pull without deleting or stashing them, and Pull can be retried", async () => {
  const { env, repo, target } = setup(false);
  try {
    const file = join(repo, "history.md");
    writeFileSync(file, "my unpublished history\n");
    const result = await pullRemote(target, "origin");
    expect(result.body).toMatchObject({ error: { code: "WORKTREE_NOT_CLEAN", message: expect.stringContaining("history.md") } });
    expect(readFileSync(file, "utf8")).toBe("my unpublished history\n");
    expect(git(repo, "stash", "list")).toBe("");
    git(repo, "stash", "push", "--include-untracked");
    expect((await pullRemote(target, "origin")).body.merged).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("published history\n");
  } finally { await env.cleanup(); }
});

test("force-with-lease pushes the checked-out master to configured remote main, without creating local main", async () => {
  const { env, repo, bare, target } = setup();
  try {
    git(repo, "fetch", "origin");
    expect((await pushRemote(target, { name: "origin", force: true })).body.ok).toBe(true);
    expect(git(bare, "rev-parse", "main")).toBe(git(repo, "rev-parse", "master"));
    expect(git(repo, "branch", "--list", "main")).toBe("");
  } finally { await env.cleanup(); }
});

test("a rejected push offers the same choice; a changed remote invalidates it", async () => {
  const { env, repo, other, target } = setup();
  try {
    const offered = await pushRemote(target, { name: "origin" });
    const conflict = offered.body.conflict as Omit<RemoteConflictChoice, "choice">;
    expect(conflict).toMatchObject({ localBranch: "master", ours: git(repo, "rev-parse", "HEAD") });
    expect(offered.body.sessionId).toBeUndefined();
    git(other, "commit", "--allow-empty", "-qm", "advance while the choice is open");
    git(other, "push", "-q", "origin", "main");
    const stale = await pullRemote(target, "origin", { ...conflict, choice: "theirs" });
    expect(stale.body).toMatchObject({ error: { code: "STALE_CONFLICT" } });
    expect(git(repo, "rev-parse", "HEAD")).toBe(conflict.ours);
  } finally { await env.cleanup(); }
});

test("force push cannot replace remote changes made after the conflict was shown, even after a later fetch", async () => {
  const { env, repo, bare, other, target } = setup();
  try {
    const offered = await pushRemote(target, { name: "origin" });
    const conflict = offered.body.conflict as Omit<RemoteConflictChoice, "choice">;
    git(other, "commit", "--allow-empty", "-qm", "new remote work");
    git(other, "push", "-q", "origin", "main");
    git(repo, "fetch", "origin");
    const input = { name: "origin", force: true, forceLease: conflict.theirs };
    expect((await pushRemote(target, input)).status).toBe(400);
    expect(git(bare, "rev-parse", "main")).toBe(git(other, "rev-parse", "HEAD"));
  } finally { await env.cleanup(); }
});

test("explicit agent resolution returns before the agent, preserves edits on failure, and allows a new pull", async () => {
  const { env, repo, target } = setup();
  let rejectStart!: (err: Error) => void;
  const hold = new Promise<never>((_resolve, reject) => { rejectStart = reject; });
  _setConflictRunStarterForTests(() => hold);
  try {
    const offered = await pullRemote(target, "origin");
    const choice = { ...offered.body.conflict as Omit<RemoteConflictChoice, "choice">, choice: "agent" as const };
    const response = await pullRemote(target, "origin", choice);
    expect(response.body).toMatchObject({ merged: false, escalated: true, sessionId: expect.any(String) });
    const local = join(repo, "unsaved.md");
    writeFileSync(local, "keep local work\n");
    rejectStart(new Error("fixture agent failed"));
    const session = join(env.dir, "gitops", "sessions", `${response.body.sessionId}.json`);
    await expect.poll(() => JSON.parse(readFileSync(session, "utf8")).status).toBe("failed");
    expect(readFileSync(local, "utf8")).toBe("keep local work\n");
    expect(git(repo, "rev-parse", "HEAD")).toBe(choice.ours);
    git(repo, "add", "--", "unsaved.md"); git(repo, "commit", "-qm", "preserve newly edited file");
    const retry = await pullRemote(target, "origin");
    expect(retry.body).toMatchObject({ conflict: { localBranch: "master" }, merged: false });
  } finally {
    rejectStart(new Error("fixture cleanup"));
    _setConflictRunStarterForTests(null);
    await env.cleanup();
  }
});
