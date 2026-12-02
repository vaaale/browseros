// /api/git-remotes must say what is true — about WHICH repository it acts on,
// and about git calls that failed.
//
// 1. An unresolvable `filesystem` fell back to BrowserOS's OWN source repo:
//
//      async function resolveRepoPath(filesystem) {
//        if (!filesystem) return getSourceRepoRoot();
//        const instance = await getGitFsInstance(filesystem);
//        return instance?.root ?? (await getSourceRepoRoot());   // ← here
//      }
//
//    so a request naming a store that no longer exists (renamed, removed, a
//    stale UI) ran against /app. Pull and Push happened to be protected by
//    their config lookup; `add` was not, and wrote a git remote into BOS's
//    own checkout.
//
// 2. Three git failures were swallowed into plausible values:
//      GET     listRemotes(repoPath).catch(() => [])  → every remote "not in git config"
//      remove  removeRemote(…).catch(() => {})        → "Remote removed." while it was not
//      update  listRemotes(…).catch(() => [])          → took the "remote missing" branch
//    Only ONE of those is an expected absence: removing a remote git already
//    does not have. That one stays tolerated, by name.
//
//   npm run test:unit -- tests/gitops/git-remotes-route-truth.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { GET, POST } from "../../src/app/api/git-remotes/route";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://local/api/git-remotes", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: { code?: string; message?: string } | string; remotes?: unknown[] } };
}

async function get(filesystem: string) {
  const res = await GET(new NextRequest(`http://local/api/git-remotes?filesystem=${encodeURIComponent(filesystem)}`));
  return { status: res.status, body: (await res.json()) as { remotes?: Array<{ name: string; inGitConfig: boolean }>; error?: { code?: string; message?: string } | string } };
}

/** user-specs as a real store, with `origin` registered in git AND in config. */
async function storeWithOrigin(dir: string): Promise<string> {
  await ensureStores();
  const store = join(specsRoot(), "user-specs");
  git(store, ["remote", "add", "origin", "/nonexistent/remote.git"]);
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(
    join(dir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: "/nonexistent/remote.git", provider: "generic", authType: "token", autoPush: false, filesystem: "user-specs" }]),
  );
  return store;
}

const codeOf = (e: unknown) => (typeof e === "object" && e ? (e as { code?: string }).code : undefined);
const messageOf = (e: unknown) => (typeof e === "string" ? e : (e as { message?: string } | undefined)?.message ?? "");

test("an unknown filesystem is refused by name — never resolved to BrowserOS's own repo", async () => {
  const { cleanup } = useTestDataDir("git-remotes-unknown-fs");
  try {
    await ensureStores();
    const pulled = await post({ action: "fetch", filesystem: "no-such-store", name: "origin" });
    expect(pulled.status).toBe(404);
    expect(codeOf(pulled.body.error)).toBe("FILESYSTEM_NOT_FOUND");

    const listed = await get("no-such-store");
    expect(listed.status).toBe(404);
    expect(codeOf(listed.body.error)).toBe("FILESYSTEM_NOT_FOUND");
  } finally {
    await cleanup();
  }
});

test("listing remotes of a repository git cannot read is an error, not 'no remotes in git'", async () => {
  const { dir, cleanup } = useTestDataDir("git-remotes-unreadable");
  try {
    const store = await storeWithOrigin(dir);
    renameSync(join(store, ".git"), join(store, ".git-moved"));
    writeFileSync(join(store, ".git"), "gitdir: /nonexistent/gitdir\n"); // still "has a .git", git cannot read it

    const listed = await get("user-specs");

    expect(listed.status, `got ${JSON.stringify(listed.body)}`).toBeGreaterThanOrEqual(500);
    expect(messageOf(listed.body.error)).toMatch(/not a git repository|nonexistent/i);
  } finally {
    await cleanup();
  }
});

test("a remote git refuses to remove is reported — and stays registered", async () => {
  test.skip(process.getuid?.() === 0, "root ignores permission bits");
  const { dir, cleanup } = useTestDataDir("git-remotes-remove-fails");
  const store = await storeWithOrigin(dir);
  chmodSync(join(store, ".git"), 0o555); // git cannot take config.lock
  try {
    const removed = await post({ action: "remove", filesystem: "user-specs", name: "origin" });

    expect(removed.body.ok, `got ${JSON.stringify(removed.body)}`).not.toBe(true);
    expect(messageOf(removed.body.error)).toMatch(/lock|permission/i);
    const configs = JSON.parse(readFileSync(join(dir, "config", "git-remotes.json"), "utf8")) as Array<{ name: string }>;
    expect(configs.map((c) => c.name), "a remote that was not removed must not vanish from BrowserOS's list").toContain("origin");
  } finally {
    chmodSync(join(store, ".git"), 0o755);
    await cleanup();
  }
});

test("removing a remote git already lacks is the one tolerated absence", async () => {
  const { dir, cleanup } = useTestDataDir("git-remotes-remove-absent");
  try {
    const store = await storeWithOrigin(dir);
    git(store, ["remote", "remove", "origin"]); // config remembers it; git does not

    const removed = await post({ action: "remove", filesystem: "user-specs", name: "origin" });

    expect(removed.body.ok, `got ${JSON.stringify(removed.body)}`).toBe(true);
    const configs = JSON.parse(readFileSync(join(dir, "config", "git-remotes.json"), "utf8")) as Array<{ name: string }>;
    expect(configs.map((c) => c.name)).not.toContain("origin");
  } finally {
    await cleanup();
  }
});

// "Not found" must mean not found. Repository discovery swallowed its own
// failures ("user-apps dir absent or not a repo — fine"), so a user-apps that
// could not be opened simply vanished from the list — and, with the fallback
// gone, a Pull on it would say "renamed or removed" about a repository that is
// right there and broken. The failure is the answer.
//
// 071: the user's marketplaces are discovered by listing user-marketplaces/, so
// the FILE goes where that folder belongs, and the Pull names one of them.
test("a repository that cannot be discovered reports why — not 'unknown repository'", async () => {
  const { dir, cleanup } = useTestDataDir("git-remotes-discovery-fails");
  try {
    await ensureStores();
    writeFileSync(join(dir, "user-marketplaces"), "a FILE where the user's marketplaces belong\n");

    const pulled = await post({ action: "fetch", filesystem: "own", name: "origin" });

    expect(codeOf(pulled.body.error), `got ${JSON.stringify(pulled.body)}`).not.toBe("FILESYSTEM_NOT_FOUND");
    expect(messageOf(pulled.body.error)).toMatch(/own/);
    expect(messageOf(pulled.body.error)).toMatch(/EEXIST|ENOTDIR|not a directory|exists/i);
  } finally {
    await cleanup();
  }
});
