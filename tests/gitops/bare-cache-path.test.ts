// The bare git cache lives in the DATA DIR, like everything else BOS writes
// at runtime.
//
//   npm run test:unit -- tests/gitops/bare-cache-path.test.ts
//
// `getBareCachePath` returned `path.join("data", ".git-cache", …)` — a
// RELATIVE path with a literal "data" — while the two other users of the same
// cache (`mount-manager.ts`'s `remoteCachePath`, the `git_mounts` tool) both
// use `join(dataDir(), ".git-cache", …)`. Three consequences, in rising order
// of how long they take to notice:
//
//   1. it ignores BOS_DATA_DIR outright;
//   2. a relative path resolves against `process.cwd()`, which under the
//      Supervisor is the VERSION'S OWN WORKTREE — so a previewed candidate
//      cloned its bare caches into its worktree, where the next teardown took
//      them, instead of into the data dir they are cached in to survive;
//   3. `path.join("data", …)` is a statically-foldable project-relative
//      directory, so Turbopack turns it into a DirAssetReference and walks the
//      whole data dir at build time looking for assets to bundle. That is a
//      FATAL build panic on any machine whose installed items are symlinked to
//      a marketplace clone outside the checkout (035-install-by-symlink) —
//      `npm run build` dies with "the symlink target leaves the configured
//      filesystem roots".
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import path from "path";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { getBareCachePath } from "../../src/lib/gitops/git-ops";
import { dataDir } from "../../src/os/data-dir";

const ROOT = join(__dirname, "../..");

test("the bare cache path is absolute, and under the data dir", async () => {
  const { dir, cleanup } = useTestDataDir("bare-cache-path");
  try {
    const p = getBareCachePath("https://example.com/org/repo.git");

    expect(path.isAbsolute(p), `expected an absolute path, got ${p}`).toBe(true);
    expect(p.startsWith(path.join(dir, ".git-cache") + path.sep), `expected it under ${dir}/.git-cache, got ${p}`).toBe(true);
    // It honours the data dir, which is what BOS_DATA_DIR sets per version.
    expect(p.startsWith(dataDir())).toBe(true);
    expect(p.endsWith(".git")).toBe(true);
  } finally {
    await cleanup();
  }
});

test("it agrees with the other users of the same cache", async () => {
  const { dir, cleanup } = useTestDataDir("bare-cache-agree");
  try {
    // mount-manager.ts and the git_mounts tool both build
    // `<dataDir>/.git-cache/<name>`; this must be the same directory, or two
    // halves of one cache live in two places.
    expect(path.dirname(getBareCachePath("https://example.com/a.git"))).toBe(path.join(dir, ".git-cache"));
  } finally {
    await cleanup();
  }
});

test("no module joins a bare \"data\" literal as a path root", () => {
  // The Turbopack half (3). A project-relative `path.join("data", …)` is a
  // directory the bundler will try to resolve and walk; the data dir is
  // runtime state and must always be reached through `dataDir()`.
  // Comments stripped, like tests/os/chats-dir-single-source.test.ts: the
  // explanation of why this is wrong necessarily spells out the wrong thing.
  const src = readFileSync(join(ROOT, "src/lib/gitops/git-ops.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  expect(src).not.toMatch(/path\.join\(\s*["']data["']/);
});
