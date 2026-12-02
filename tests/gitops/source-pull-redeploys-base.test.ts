// REPRODUCTION: "There is no button to control Speak aloud in the Role Play app"
// (Dokploy, 2026-10-21).
//
// Settings → Repositories → Pull on BrowserOS's own source fast-forwarded base's
// checkout (/app) to 254452d8 and answered "Fast-forwarded to 'origin/claude'".
// But that base is `next start`, built at 47eb5f20 twenty seconds earlier, and
// nothing rebuilt it — so it went on serving the old voice broker, which never
// pushes the output switch the Role Play Voice button waits for:
//
//   // src/lib/gitops/remote-sync.ts — the source repo treated like any other
//   await fastForwardMerge(repoPath, name, targetBranch);
//   return ok({ ok: true, merged: true, message: `Fast-forwarded to …` });
//
// The source repo is the checkout base's server runs from (getSourceRepoRoot
// resolves the MAIN worktree, from any version), so a Pull that moves it must
// say base has to be redeployed: `redeployBase: true`, which the Pull dialog
// acts on through the Supervisor's `base/redeploy` (redeployBaseAndWait).
//
// Drives pullRemote with the target the route builds for `bos-src`, over a real
// git repository and a real local remote.
//   npm run test:unit -- tests/gitops/source-pull-redeploys-base.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { pullRemote } from "../../src/lib/gitops/remote-sync";
import { SOURCE_FS_ID } from "../../src/lib/gitops/filesystems";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A checkout with an `origin` that has `behind` commits it has not seen. */
function checkoutBehindOrigin(dataDir: string, fsId: string, behind: number) {
  const root = mkdtempSync(join(tmpdir(), "source-pull-"));
  const bare = join(root, "origin.git");
  const repo = join(root, "checkout");
  const other = join(root, "other");
  git(root, ["init", "-q", "--bare", "-b", "claude", bare]);
  git(root, ["clone", "-q", bare, repo]);
  writeFileSync(join(repo, "README.md"), "bos\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  git(repo, ["push", "-q", "origin", "claude"]);
  git(root, ["clone", "-q", bare, other]);
  for (let i = 0; i < behind; i++) {
    writeFileSync(join(other, `upstream-${i}.md`), "upstream\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", `upstream ${i}`]);
  }
  if (behind) git(other, ["push", "-q", "origin", "claude"]);
  mkdirSync(join(dataDir, "config"), { recursive: true });
  writeFileSync(
    join(dataDir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: bare, provider: "generic", authType: "token", autoPush: false, filesystem: fsId, defaultBranch: "claude" }]),
  );
  return { repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Run under a Supervisor (nothing listening: pullRemote must not call it). */
async function underSupervisor<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:1";
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
  }
}

test("a Pull that moves BrowserOS's own checkout under a Supervisor says base must be redeployed", async () => {
  const { dir, cleanup } = useTestDataDir("source-pull-redeploy");
  const { repo, cleanup: rm } = checkoutBehindOrigin(dir, SOURCE_FS_ID, 1);
  try {
    const before = git(repo, ["rev-parse", "HEAD"]);
    const out = await underSupervisor(() => pullRemote({ repoPath: repo, fsId: SOURCE_FS_ID }, "origin"));

    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.merged).toBe(true);
    expect(git(repo, ["rev-parse", "HEAD"])).not.toBe(before);
    expect(out.body.redeployBase, "the running base was built from the old commit").toBe(true);
    expect(String(out.body.message)).toMatch(/rebuild/i);
  } finally {
    rm();
    await cleanup();
  }
});

test("without a Supervisor there is no base to redeploy — `next dev` reloads what it reads", async () => {
  const { dir, cleanup } = useTestDataDir("source-pull-no-supervisor");
  const { repo, cleanup: rm } = checkoutBehindOrigin(dir, SOURCE_FS_ID, 1);
  try {
    const out = await pullRemote({ repoPath: repo, fsId: SOURCE_FS_ID }, "origin");
    expect(out.body.merged).toBe(true);
    expect(out.body.redeployBase).toBeUndefined();
  } finally {
    rm();
    await cleanup();
  }
});

test("a Pull of another repository never asks to redeploy base", async () => {
  const { dir, cleanup } = useTestDataDir("source-pull-other-repo");
  const { repo, cleanup: rm } = checkoutBehindOrigin(dir, "user-specs", 1);
  try {
    const out = await underSupervisor(() => pullRemote({ repoPath: repo, fsId: "user-specs" }, "origin"));
    expect(out.body.merged).toBe(true);
    expect(out.body.redeployBase).toBeUndefined();
  } finally {
    rm();
    await cleanup();
  }
});

test("a Pull that changes nothing never asks to redeploy base", async () => {
  const { dir, cleanup } = useTestDataDir("source-pull-up-to-date");
  const { repo, cleanup: rm } = checkoutBehindOrigin(dir, SOURCE_FS_ID, 0);
  try {
    const out = await underSupervisor(() => pullRemote({ repoPath: repo, fsId: SOURCE_FS_ID }, "origin"));
    expect(out.status).toBe(200);
    expect(out.body.redeployBase).toBeUndefined();
  } finally {
    rm();
    await cleanup();
  }
});
