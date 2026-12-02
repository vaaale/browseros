// A git credential never rides in a remote's URL, and never reaches git-ops.log.
//
// Reproduction, three places:
//  1. Adding a remote accepted `https://<token>@host/…` and
//     `https://user:pass@host/…` (POST /api/git-remotes `add`/`update`, the
//     `git_add_remote` tool): the token was written into .git/config and
//     data/config/git-remotes.json, and shown back in the Repositories UI —
//     while the token store, which the credential helper reads, exists for it.
//  2. `sanitizeUrl` in src/lib/gitops/logging.ts masked only `user:pass@`:
//        const URL_CREDENTIAL_RE = /(https?:\/\/)[^:]+:[^@]+@/gi;
//     so a bare token in the userinfo (`https://ghp…@github.com`, GitLab's
//     `https://oauth2:<token>@…` aside) passed through.
//  3. The git-ops.log FILE record was written unredacted — only the copy
//     forwarded to central logging went through `redactSensitiveStrings`:
//        this.writeRecord(record)          // record: the entry as given
//
// Now a remote URL with credentials in it is refused by name (they go in the
// token store), SSH's bare user (`git@…`) still allowed; and the git-ops.log
// record is redacted by the one log redaction (tools/supervisor/redact.cjs).
//
// And the token store had to be one the TOOL reaches: `git_add_remote` saved
// its `token` under `git_remote:<name>:<authType>`, a key nothing reads — the
// credential helper reads `token:<name>` / `ssh:<name>`, which the route
// writes (setRemoteToken / setRemoteSshKey). So "put the credential in the
// token store" was advice the agent could not follow.
//
//   npm run test:unit -- tests/gitops/remote-url-credentials.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { POST } from "../../src/app/api/git-remotes/route";
import { assistantTools } from "../../src/lib/assistant/registry";
import { gitLogger } from "../../src/lib/gitops/logging";
import { getRemoteSshKey, getRemoteToken } from "../../src/lib/gitops/git-credential-helper";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
let store: string;
test.beforeEach(async () => {
  env = useTestDataDir("remote-url-credentials");
  await ensureStores();
  store = join(specsRoot(), "user-specs");
});
test.afterEach(async () => {
  await env.cleanup();
});

const gitRemotes = () => execFileSync("git", ["remote", "-v"], { cwd: store, encoding: "utf8" });
const savedConfig = () => {
  const file = join(env.dir, "config", "git-remotes.json");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://local/api/git-remotes", { method: "POST", body: JSON.stringify({ filesystem: "user-specs", ...body }) }));
  return { status: res.status, body: (await res.json()) as { error?: { code?: string; message?: string } } };
}

const WITH_CREDENTIALS = [
  "https://fixturetoken0001@github.example.com/a/b.git",
  "https://alex:fixturepass0002@gitlab.example.com/a/b.git",
  "http://oauth2:fixturetoken0003@gitlab.example.com/a/b.git",
  "ssh://git:fixturepass0004@gitlab.example.com/a/b.git",
];

test("adding a remote whose URL carries a credential is refused, naming the token store, and nothing is saved", async () => {
  for (const url of WITH_CREDENTIALS) {
    const res = await post({ action: "add", name: "fixture-cred", url, authType: "token" });
    expect(res.status, url).toBe(400);
    expect(res.body.error?.code, url).toBe("INVALID_URL");
    expect(res.body.error?.message, url).toMatch(/credential/i);
    expect(`${res.body.error?.message} ${res.body.error?.suggestion ?? ""}`, url).toMatch(/token/i);
    expect(JSON.stringify(res.body), url).not.toMatch(/fixture(token|pass)000/);
  }
  expect(gitRemotes()).not.toContain("fixture");
  expect(savedConfig()).not.toContain("fixture");
});

test("SSH's bare user is not a credential: git@ and ssh://git@ remotes are added", async () => {
  expect((await post({ action: "add", name: "fixture-scp", url: "git@gitlab.example.com:a/b.git", authType: "ssh" })).status).toBe(200);
  expect((await post({ action: "add", name: "fixture-ssh", url: "ssh://git@gitlab.example.com/a/b.git", authType: "ssh" })).status).toBe(200);
  expect(gitRemotes()).toContain("git@gitlab.example.com:a/b.git");
});

test("updating a remote's URL to one carrying a credential is refused", async () => {
  expect((await post({ action: "add", name: "fixture-up", url: "https://gitlab.example.com/a/b.git", authType: "token" })).status).toBe(200);
  const res = await post({ action: "update", name: "fixture-up", patch: { url: "https://fixturetoken0005@gitlab.example.com/a/b.git" } });
  expect(res.status).toBe(400);
  expect(res.body.error?.code).toBe("INVALID_URL");
  expect(gitRemotes()).not.toContain("fixturetoken0005");
  expect(savedConfig()).not.toContain("fixturetoken0005");
});

test("the git_add_remote tool refuses a URL carrying a credential", async () => {
  const out = await assistantTools().git_add_remote.execute!(
    { repoPath: store, name: "fixture-tool", url: "https://fixturetoken0006@github.example.com/a/b.git", authType: "token" },
    { agentId: "assistant", runId: "r", conversationId: "c" } as unknown as ToolContext,
  );
  const parsed = JSON.parse(String(out)) as { error?: { code?: string; message?: string } };
  expect(parsed.error?.code).toBe("INVALID_URL");
  expect(gitRemotes()).not.toContain("fixturetoken0006");
});

test("the git_add_remote tool's credential lands where the credential helper reads it, and git_remove_remote clears it", async () => {
  const ctx = { agentId: "assistant", runId: "r", conversationId: "c" } as unknown as ToolContext;
  const added = JSON.parse(String(await assistantTools().git_add_remote.execute!(
    { repoPath: store, name: "fixture-tok", url: "https://gitlab.example.com/a/b.git", authType: "token", token: "fixture-stored-0009" },
    ctx,
  ))) as { name?: string; error?: unknown };
  expect(added.error).toBeUndefined();
  expect(await getRemoteToken("fixture-tok")).toBe("fixture-stored-0009");

  await assistantTools().git_add_remote.execute!({ repoPath: store, name: "fixture-key", url: "git@gitlab.example.com:a/b.git", authType: "ssh", token: "fixture-key-0010" }, ctx);
  expect((await getRemoteSshKey("fixture-key"))?.keyData).toBe("fixture-key-0010");

  await assistantTools().git_remove_remote.execute!({ repoPath: store, name: "fixture-tok" }, ctx);
  expect(await getRemoteToken("fixture-tok")).toBeNull();
});

test("git-ops.log holds no URL userinfo and no secret-named value — the file record, not just the forwarded copy", async () => {
  gitLogger().info({ op: "fixture.clone", remote: "https://fixturetoken0007@github.example.com/a/b.git", success: true });
  gitLogger().error({
    op: "fixture.push",
    remote: "origin",
    error: { code: "X", message: "fatal: could not read from https://oauth2:fixturetoken0008@gitlab.example.com/a/b.git" },
  });
  await gitLogger().flush();
  const log = readFileSync(join(env.dir, "logs", "git-ops.log"), "utf8");
  expect(log).toContain("fixture.clone");
  expect(log).not.toContain("fixturetoken0007");
  expect(log).not.toContain("fixturetoken0008");
  expect(log).toContain("https://***@github.example.com/a/b.git");
});
