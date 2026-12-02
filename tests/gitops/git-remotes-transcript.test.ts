// Pull and Push answer with the git commands they actually ran — and what git
// actually said — so Settings → Repositories can show the user git's own
// output rather than a sentence BOS composed about it.
//
// The ask (2026-10-16): after a promote reported a push failure, Pull and Push
// on Settings → Repositories "seemingly succeeded" and nothing changed. The
// summaries were true but unverifiable; the user wants to SEE `git fetch`,
// `git merge --ff-only`, `git push` and their output to be confident.
//
// Every git CLI call goes through runGit (git-ops.ts), so that is where the
// transcript is recorded — these tests drive the real route against real
// repositories and check the commands came from git, not from a template.
//   npm run test:unit -- tests/gitops/git-remotes-transcript.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { POST } from "../../src/app/api/git-remotes/route";
import { redactCredentials } from "../../src/lib/gitops/transcript";

interface Invocation { command: string; exitCode: number; stdout: string; stderr: string }

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

async function act(action: string) {
  const res = await POST(
    new NextRequest("http://local/api/git-remotes", {
      method: "POST",
      body: JSON.stringify({ action, filesystem: "user-specs", name: "origin" }),
    }),
  );
  return (await res.json()) as { transcript?: Invocation[]; error?: { message?: string }; message?: string };
}

/** user-specs published to a bare remote, registered in BOS's remote config. */
async function publishedStore(dir: string, remote: string): Promise<{ store: string; branch: string }> {
  await ensureStores();
  const store = join(specsRoot(), "user-specs");
  const branch = git(store, ["rev-parse", "--abbrev-ref", "HEAD"]);
  git(remote, ["init", "-q", "--bare"]);
  git(store, ["remote", "add", "origin", remote]);
  git(store, ["push", "-q", "origin", branch]);
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(
    join(dir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: remote, provider: "generic", authType: "token", autoPush: false, filesystem: "user-specs" }]),
  );
  return { store, branch };
}

test("Pull answers with the fetch and the fast-forward it ran, in git's own words", async () => {
  const { dir, cleanup } = useTestDataDir("transcript-pull");
  const remote = mkdtempSync(join(tmpdir(), "transcript-pull-remote-"));
  const other = mkdtempSync(join(tmpdir(), "transcript-pull-other-"));
  try {
    const { branch } = await publishedStore(dir, remote);
    git(tmpdir(), ["clone", "-q", "-b", branch, remote, other]);
    writeFileSync(join(other, "elsewhere.md"), "published by another clone\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "elsewhere"]);
    git(other, ["push", "-q", "origin", branch]);

    const body = await act("fetch");

    const transcript = body.transcript ?? [];
    const fetch = transcript.find((t) => t.command.startsWith("git fetch -- origin"));
    expect(fetch, `no fetch in ${JSON.stringify(transcript)}`).toBeTruthy();
    expect(fetch!.exitCode).toBe(0);
    expect(fetch!.stderr, "git fetch reports where it fetched from — on stderr, verbatim").toContain(remote);
    const ff = transcript.find((t) => t.command === `git merge --ff-only origin/${branch}`);
    expect(ff, `no fast-forward in ${JSON.stringify(transcript)}`).toBeTruthy();
    expect(ff!.exitCode).toBe(0);
    expect(`${ff!.stdout}\n${ff!.stderr}`).toMatch(/Fast-forward/);
  } finally {
    rmSync(remote, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    await cleanup();
  }
});

for (const divergent of [false, true]) {
test(divergent ? "a failed recovery reports both Git push rejections" : "a policy rejection does not attempt push recovery", async () => {
  const { dir, cleanup } = useTestDataDir("transcript-push");
  const remote = mkdtempSync(join(tmpdir(), "transcript-push-remote-"));
  const other = mkdtempSync(join(tmpdir(), "transcript-push-other-"));
  try {
    const { store, branch } = await publishedStore(dir, remote);
    if (divergent) {
      git(tmpdir(), ["clone", "-q", "-b", branch, remote, other]);
      git(other, ["commit", "-q", "--allow-empty", "-m", "published elsewhere"]);
      git(other, ["push", "-q", "origin", branch]);
    }
    mkdirSync(join(remote, "hooks"), { recursive: true });
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      '#!/bin/sh\necho "policy rejection" >&2\nexit 1\n',
    );
    chmodSync(join(remote, "hooks", "pre-receive"), 0o755);
    writeFileSync(join(store, "local.md"), "a local commit\n");
    git(store, ["add", "-A"]);
    git(store, ["commit", "-q", "-m", "local"]);

    const body = await act("push");

    const pushes = (body.transcript ?? []).filter((t) => t.command.startsWith("git push -- origin"));
    expect(pushes.length, `got ${JSON.stringify(body.transcript)}`).toBe(divergent ? 2 : 1);
    expect(pushes.every((p) => p.exitCode !== 0)).toBe(true);
    if (divergent) expect(pushes[0].stderr).toMatch(/fetch first|non-fast-forward/);
    expect(pushes.at(-1)?.stderr).toContain("policy rejection");
    if (!divergent) expect(body.transcript?.some((t) => t.command.startsWith("git fetch"))).toBe(false);
  } finally {
    rmSync(remote, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    await cleanup();
  }
});
}

test("a credential in a URL never reaches a transcript", () => {
  const out = redactCredentials("fatal: unable to access 'https://alice:s3cret@git.example.invalid/x.git/'");
  expect(out).not.toContain("s3cret");
  expect(out).not.toContain("alice");
  expect(out).toContain("https://***@git.example.invalid/x.git/");
});
