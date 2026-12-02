// 053 FR-008/FR-008b — credentials resolve from the REMOTE'S URL, once.
//
// REPRODUCTION. In the observed run the agent called `git_push` against a
// repository BOS had registered itself, with a credential BOS had already
// recorded at registration (050 FR-001a) — and it failed. So the agent pasted a
// live GitLab PAT inline into a tool-call argument, where it is now persisted
// in the conversation file forever.
//
// The cause is one missing argument, repeated four times:
//
//     resolveAuth(remoteName, at)          // provider undefined
//
// and `resolveAuth`'s OAuth arm opens with `if (!provider) return null`. OAuth
// is provider-wide — connected once in Settings → Git Providers, keyed by
// provider, not by remote name — so the branch that holds the credential 050
// records was unreachable BY CONSTRUCTION. No amount of configuring could have
// made it work.
//
// `resolveAuthForUrl` already does this correctly: it matches by HOST, which is
// what a credential is actually keyed to. The fix is to ask it, from the one
// thing a caller always has — the repository and the remote's name.
//
//   npm run test:unit -- tests/gitops/repo-auth.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { execFileSync } from "child_process";
import { mkdirSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { resolveAuthForRepo } from "../../src/lib/gitops/auth";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A repo with a remote, as a registered project has. */
function repoWithRemote(dir: string, url: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["remote", "add", "origin", url]);
  return dir;
}

test("credentials are resolved from the remote's URL, not its name", async () => {
  const { dir, cleanup } = useTestDataDir("repo-auth-url");
  try {
    const repo = repoWithRemote(join(dir, "repositories", "fpsoffice"), "https://gitlab.example.com/alex/fpsoffice.git");

    // A remote config for a DIFFERENT repository on the SAME host — which is
    // what makes this work for a self-hosted provider: a credential for that
    // host is a credential for this URL.
    const { addRemoteConfig } = await import("../../src/lib/gitops/remote-config");
    addRemoteConfig({
      name: "origin",
      url: "https://gitlab.example.com/alex/other.git",
      provider: "gitlab",
      authType: "token",
      autoPush: false,
      filesystem: "other",
    });
    const { setRemoteToken } = await import("../../src/lib/gitops/git-credential-helper");
    await setRemoteToken("origin", "the-stored-token");

    const auth = await resolveAuthForRepo(repo, "origin");

    expect(auth, "a credential recorded for this HOST must be found").not.toBeNull();
    expect(auth?.type).toBe("token");
  } finally {
    await cleanup();
  }
});

test("a repo whose remote is on an unknown host resolves to null, not to someone else's credential", async () => {
  const { dir, cleanup } = useTestDataDir("repo-auth-unknown");
  try {
    const repo = repoWithRemote(join(dir, "repositories", "elsewhere"), "https://unknown.example.org/a/b.git");
    expect(await resolveAuthForRepo(repo, "origin")).toBeNull();
  } finally {
    await cleanup();
  }
});

test("a repo with no such remote resolves to null rather than throwing", async () => {
  const { dir, cleanup } = useTestDataDir("repo-auth-noremote");
  try {
    const repo = repoWithRemote(join(dir, "repositories", "noremote"), "https://gitlab.example.com/a/b.git");
    expect(await resolveAuthForRepo(repo, "upstream")).toBeNull();
  } finally {
    await cleanup();
  }
});

test("every git tool resolves credentials through the ONE repo-aware helper", () => {
  // FR-008b. There were FOUR hand-copied `buildAuth` functions, and all four
  // carried the same unreachable-OAuth defect — the copies did not merely
  // duplicate the policy, they duplicated the bug. A fifth copy appearing is
  // what this assertion exists to catch, since the symptom (an agent pasting a
  // PAT) shows up nowhere near the code.
  const tools = {
    // These three operate on a repository that already exists locally, so the
    // remote's URL is readable from it.
    "src/lib/assistant/tools/server/git-push.ts": "buildRepoAuth",
    "src/lib/assistant/tools/server/git-merge.ts": "buildRepoAuth",
    "src/lib/assistant/tools/server/git-fetch.ts": "buildRepoAuth",
    // `git_mount` is the call that CREATES the local repository, so there is no
    // local remote to read — its question is the URL's, which is exactly what
    // `resolveAuthForUrl` was written for.
    "src/lib/assistant/tools/server/git-mounts.ts": "resolveAuthForUrl",
  };
  for (const [rel, expected] of Object.entries(tools)) {
    const src = read(rel);
    expect(src, `${rel} must use the shared resolver`).toContain(expected);
    // No module may keep its own copy of the policy.
    expect(src, `${rel} must not re-declare buildAuth`).not.toMatch(/async function buildAuth\(/);
    // The specific shape of the bug: asking for a credential by remote NAME
    // with no provider, which makes the OAuth branch unreachable.
    expect(src, `${rel} must not resolve by remote name alone`).not.toMatch(/resolveAuth\(\s*remoteName\s*,\s*at\s*\)/);
  }
});
