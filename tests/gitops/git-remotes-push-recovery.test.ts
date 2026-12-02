// A Push whose automatic recovery fails must say WHY the recovery failed.
//
// `POST /api/git-remotes {action:"push"}` recovers a rejected push the way Pull
// does — fetch, rebase, push again. When that recovery itself failed, the cause
// was thrown away:
//
//   } catch {
//     // Recovery itself failed (e.g. remote unreachable) — fall
//     // through to reporting the original push error below.
//   }
//
// so the user saw only the FIRST rejection — the one recovery exists to get
// past — and nothing was logged. If the retried push was rejected for a new
// reason, or the fetch failed, there was no trace of it anywhere: the kind of
// failure that read as "Push did nothing" on Settings → Repositories
// (prod, 2026-10-16).
//
// Another clone publishes first, so only the recovery push reaches the
// remote's policy hook.
//   npm run test:unit -- tests/gitops/git-remotes-push-recovery.test.ts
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

test("a push whose recovery is rejected again reports the recovery's own failure", async () => {
  const { dir, cleanup } = useTestDataDir("push-recovery-cause");
  const remote = mkdtempSync(join(tmpdir(), "push-recovery-cause-remote-"));
  const other = mkdtempSync(join(tmpdir(), "push-recovery-cause-other-"));
  try {
    await ensureStores();
    const store = join(specsRoot(), "user-specs");
    const branch = git(store, ["rev-parse", "--abbrev-ref", "HEAD"]);

    git(remote, ["init", "-q", "--bare"]);
    git(store, ["remote", "add", "origin", remote]);
    git(store, ["push", "-q", "origin", branch]); // shared history, BEFORE the hook
    git(tmpdir(), ["clone", "-q", "-b", branch, remote, other]);
    git(other, ["commit", "-q", "--allow-empty", "-m", "published elsewhere"]);
    git(other, ["push", "-q", "origin", branch]);
    mkdirSync(join(remote, "hooks"), { recursive: true });
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      '#!/bin/sh\necho "policy rejection" >&2\nexit 1\n',
    );
    chmodSync(join(remote, "hooks", "pre-receive"), 0o755);

    writeFileSync(join(store, "local.md"), "a local commit\n");
    git(store, ["add", "-A"]);
    git(store, ["commit", "-q", "-m", "local"]);

    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      join(dir, "config", "git-remotes.json"),
      JSON.stringify([{ name: "origin", url: remote, provider: "generic", authType: "token", autoPush: false, filesystem: "user-specs" }]),
    );

    const res = await POST(
      new NextRequest("http://local/api/git-remotes", {
        method: "POST",
        body: JSON.stringify({ action: "push", filesystem: "user-specs", name: "origin" }),
      }),
    );
    const body = (await res.json()) as { error?: { message?: string } };

    expect(body.error?.message, "the original rejection is still reported").toMatch(/fetch first|non-fast-forward/);
    expect(body.error?.message, "and so is the recovery's own, which used to be discarded").toContain("policy rejection");
  } finally {
    rmSync(remote, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    await cleanup();
  }
});
