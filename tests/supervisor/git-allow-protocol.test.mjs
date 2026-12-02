// REPRODUCTION — the Supervisor's git ran whatever transport a remote named:
//   node --test tests/supervisor/git-allow-protocol.test.mjs
//
// tools/supervisor/lib/gitutil.mjs:
//
//     const { stdout } = await exec("git", args, { cwd, maxBuffer, ...(env ? { env: … } : {}) });
//
// with nothing restricting git's transports, so a remote whose URL is
// `ext::<command>` — git's transport that RUNS that command — is executed by
// the Supervisor's auto-push and preview fetches (push.mjs, preview.mjs) as
// soon as the repository's config allows `ext` (`protocol.ext.allow`), which
// anything able to write that config can arrange. BOS checks URLs where they
// enter (src/lib/gitops/remote-url.ts); this is the defence behind that check:
// GIT_ALLOW_PROTOCOL overrides every `protocol.*.allow` setting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { git } = await import("../../tools/supervisor/lib/gitutil.mjs");

test("a fetch through the Supervisor's git never runs an ext:: remote, whatever the repository's config allows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sup-allow-proto-"));
  try {
    const repo = join(dir, "repo");
    const marker = join(dir, "ext-ran");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "planted", `ext::sh -c touch% ${marker}`]);
    execFileSync("git", ["-C", repo, "config", "protocol.ext.allow", "always"]);

    await assert.rejects(git(["fetch", "--", "planted", "main"], repo));

    assert.equal(existsSync(marker), false, "git ran the ext:: command");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a local remote still works — BOS's own bos-default is a local path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sup-allow-proto-"));
  try {
    const up = join(dir, "up");
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", up]);
    execFileSync("git", ["-C", up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "bos-default", up]);

    await git(["fetch", "--", "bos-default", "main"], repo);

    assert.ok(await git(["rev-parse", "refs/remotes/bos-default/main"], repo));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
