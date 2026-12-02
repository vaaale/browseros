// REPRODUCTION — git remote URLs had a deny-list of one (integrations/001
// FR-011: "allowlist only https://, http:// (with explicit user opt-in for
// self-hosted), and git@ (SSH)"):
//   npm run test:unit -- tests/gitops/remote-url-allow-list.test.ts
//
//     if (url.startsWith("git://")) { return err("INVALID_URL", …) }   // route ~159, ~262; tool ~57
//     …
//     await addRemote(repoPath, uniqueName, url);    // ["remote", "add", name, url]
//
// So `ext::sh -c …` (git's transport that RUNS A COMMAND on the next fetch),
// `file://` and plain local paths (which read this machine's repositories),
// and unencrypted `http://` were all accepted — by Settings, by the agent's
// git_add_remote, by git_list_branches (`ls-remote <url>` straight away), by
// Settings → Repositories' clone and by the setup wizard. And a name or URL
// beginning with `-` reached git where an option goes.
//
// The unit suite sets BOS_TEST_LOCAL_GIT_REMOTES=1 (playwright.unit.config.ts)
// so the many tests that use a local bare repository as a remote keep working;
// every test here that asserts a LOCAL refusal clears it for its own duration.
// Product code has no other way to admit a local path.
//
// The last test is the defence in depth: a remote that reached git config by
// some other way (by hand, an old BOS) must still not run `ext::` on a Pull,
// even when the repository's own config says `protocol.ext.allow=always` —
// BOS's git runs with GIT_ALLOW_PROTOCOL, which overrides config.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { POST as remotesPOST } from "../../src/app/api/git-remotes/route";
import { POST as repositoriesPOST } from "../../src/app/api/repositories/route";
import { POST as setupReposPOST } from "../../src/app/api/system/setup/repos/route";
import { PATCH as configPATCH } from "../../src/app/api/config/route";
import { gitRemotesTools } from "../../src/lib/assistant/tools/server/git-remotes";
import type { ToolContext } from "../../src/lib/assistant/tools";

const LOCAL_ENV = "BOS_TEST_LOCAL_GIT_REMOTES";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const errorCode = (e: unknown) => (typeof e === "object" && e ? (e as { code?: string }).code : undefined);

async function remotes(body: Record<string, unknown>) {
  const res = await remotesPOST(new NextRequest("http://bos/api/git-remotes", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: { code?: string; message?: string } } };
}

const ctx = { signal: new AbortController().signal, conversationId: "c", agentId: "t", onEvent: () => {}, elicit: async () => "" } as unknown as ToolContext;
async function tool(name: string, input: Record<string, unknown>): Promise<{ error?: { code?: string; message?: string }; branches?: string[] }> {
  const t = gitRemotesTools()[name];
  if (!t?.execute) throw new Error(`missing tool ${name}`);
  return JSON.parse(String(await t.execute(input, ctx)));
}

/** A real repository with one commit, to stand in for "a repository on this machine". */
function localRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "remote-allow-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "secret.txt"), "host file\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  made.push(dir);
  return dir;
}

/** Run `fn` as product code runs: with no test allowance for local paths. */
async function withoutLocalAllowance<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env[LOCAL_ENV];
  delete process.env[LOCAL_ENV];
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[LOCAL_ENV];
    else process.env[LOCAL_ENV] = saved;
  }
}

const gitRemoteNames = (repo: string) => git(repo, "remote").split("\n").filter(Boolean);

let env: ReturnType<typeof useTestDataDir>;
let store: string;
const made: string[] = [];

test.beforeEach(async () => {
  env = useTestDataDir("remote-url-allow-list");
  await ensureStores();
  store = join(specsRoot(), "user-specs");
});

test.afterEach(async () => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  await env.cleanup();
});

test.describe("adding a remote (Settings → the remotes API)", () => {
  test("ext:: is refused before git sees it", async () => {
    const marker = join(env.dir, "ext-ran");
    const r = await remotes({ action: "add", filesystem: "user-specs", name: "evil", url: `ext::sh -c touch% ${marker}`, authType: "token" });

    expect(r.status).toBe(400);
    expect(errorCode(r.body.error)).toBe("INVALID_URL");
    expect(gitRemoteNames(store)).not.toContain("evil");
  });

  for (const url of ["file:///etc", "/srv/repos/app.git", "../sibling.git", "git://example.com/a.git", "ftp://example.com/a.git", "fd::17", "example.com:owner/repo.git"]) {
    test(`${url} is refused`, async () => {
      const r = await withoutLocalAllowance(() => remotes({ action: "add", filesystem: "user-specs", name: "nope", url, authType: "token" }));

      expect(r.status).toBe(400);
      expect(errorCode(r.body.error)).toBe("INVALID_URL");
      expect(gitRemoteNames(store)).not.toContain("nope");
    });
  }

  for (const url of ["ssh://-oProxyCommand=touch%20x/a.git", "git@-oProxyCommand=x:a.git", "https://-x/a.git", "-uhttps://example.com/a.git"]) {
    test(`a host or URL that git would read as an option is refused: ${url}`, async () => {
      const r = await remotes({ action: "add", filesystem: "user-specs", name: "dash", url, authType: "token" });
      expect(r.status).toBe(400);
      expect(errorCode(r.body.error)).toBe("INVALID_URL");
    });
  }

  test("a name that begins with '-' is refused before git sees it", async () => {
    const r = await remotes({ action: "add", filesystem: "user-specs", name: "-v", url: "https://example.com/o/r.git", authType: "token" });

    expect(r.status).toBe(400);
    expect(errorCode(r.body.error)).toBe("INVALID_NAME");
  });

  for (const url of ["https://example.com/o/r.git", "ssh://git@example.com:2222/o/r.git", "git@example.com:o/r.git"]) {
    test(`${url} is accepted`, async () => {
      const r = await remotes({ action: "add", filesystem: "user-specs", name: "fine", url, authType: "token" });

      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(git(store, "remote", "get-url", "fine")).toBe(url);
    });
  }

  test("http:// needs the user's opt-in", async () => {
    const refused = await remotes({ action: "add", filesystem: "user-specs", name: "lan", url: "http://git.example/o/r.git", authType: "token" });
    expect(refused.status).toBe(400);
    expect(errorCode(refused.body.error)).toBe("INVALID_URL");
    expect(refused.body.error?.message).toMatch(/Allow http/);

    const optIn = await configPATCH(new NextRequest("http://bos/api/config", {
      method: "PATCH",
      body: JSON.stringify({ namespace: "self-modification", values: { allowHttpRemotes: true } }),
    }));
    expect(optIn.status).toBe(200);

    const accepted = await remotes({ action: "add", filesystem: "user-specs", name: "lan", url: "http://git.example/o/r.git", authType: "token" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  });

  test("editing a remote's URL to ext:: is refused, and git keeps the old URL", async () => {
    expect((await remotes({ action: "add", filesystem: "user-specs", name: "up", url: "https://example.com/o/r.git", authType: "token" })).status).toBe(200);

    const r = await remotes({ action: "update", filesystem: "user-specs", name: "up", patch: { url: "ext::sh -c id" } });

    expect(r.status).toBe(400);
    expect(errorCode(r.body.error)).toBe("INVALID_URL");
    expect(git(store, "remote", "get-url", "up")).toBe("https://example.com/o/r.git");
  });
});

test.describe("the agent's git tools", () => {
  test("git_add_remote refuses ext::", async () => {
    const out = await tool("git_add_remote", { repoPath: store, name: "evil", url: "ext::sh -c id", authType: "token" });

    expect(errorCode(out.error)).toBe("INVALID_URL");
    expect(gitRemoteNames(store)).not.toContain("evil");
  });

  test("git_list_branches refuses a local repository", async () => {
    const repo = localRepo();
    const out = await withoutLocalAllowance(() => tool("git_list_branches", { url: `file://${repo}`, authType: "token" }));

    expect(errorCode(out.error)).toBe("INVALID_URL");
    expect(out.branches).toBeUndefined();
  });

  test("git_list_branches refuses ext::", async () => {
    const out = await tool("git_list_branches", { url: "ext::sh -c id", authType: "token" });
    expect(errorCode(out.error)).toBe("INVALID_URL");
  });
});

test.describe("cloning a repository the user named", () => {
  test("Settings → Repositories refuses to clone a local repository", async () => {
    const repo = localRepo();
    const res = await withoutLocalAllowance(() =>
      repositoriesPOST(new NextRequest("http://bos/api/repositories", { method: "POST", body: JSON.stringify({ op: "add", id: "stolen", url: `file://${repo}` }) })),
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not an allowed remote|local/i);
    expect(existsSync(join(env.dir, "repositories", "stolen"))).toBe(false);
  });

  test("Settings → Repositories refuses to clone a local path as one of the user's marketplaces", async () => {
    const repo = localRepo();
    const res = await withoutLocalAllowance(() =>
      repositoriesPOST(new NextRequest("http://bos/api/repositories", { method: "POST", body: JSON.stringify({ op: "add", kind: "marketplace", id: "stolen-mk", url: repo }) })),
    );

    expect(res.status).toBe(400);
    expect(existsSync(join(env.dir, "user-marketplaces", "stolen-mk"))).toBe(false);
  });

  test("the setup wizard refuses a local repository as the system specs' remote", async () => {
    const repo = localRepo();
    const res = await withoutLocalAllowance(() =>
      setupReposPOST(new NextRequest("http://bos/api/system/setup/repos", { method: "POST", body: JSON.stringify({ op: "bos-specs", url: `file://${repo}`, branch: "main" }) })),
    );

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(gitRemoteNames(join(specsRoot(), "bos-system-specs"))).not.toContain("origin");
  });
});

test("a Pull never runs ext::, even when the repository's own config allows it (defence in depth)", async () => {
  const marker = join(env.dir, "ext-ran");
  // Put the remote straight into git config, the way BOS's checks never would.
  git(store, "remote", "add", "planted", `ext::sh -c touch% ${marker}`);
  git(store, "config", "protocol.ext.allow", "always");
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(
    join(env.dir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "planted", url: "ext::x", provider: "generic", authType: "token", autoPush: false, filesystem: "user-specs", defaultBranch: "main" }]),
  );

  await remotes({ action: "fetch", filesystem: "user-specs", name: "planted" });

  expect(existsSync(marker), "git ran the ext:: command").toBe(false);
});
