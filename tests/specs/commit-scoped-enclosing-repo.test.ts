// An item's spec save never lands in — or gets git's advice about — a
// repository that is not the item's own.
//
//   npm run test:unit -- tests/specs/commit-scoped-enclosing-repo.test.ts
//
// commitScoped (src/lib/gitfs/store.ts) commits a directory INSIDE its repo
// (an item's spec/ inside user-apps), so it lets git find that repo by walking
// up. When user-apps was never initialised, git walks on and finds the next
// repository up. In a deployment that is the BOS checkout, which ignores
// data/, so git answered:
//
//   The following paths are ignored by one of your .gitignore files: data
//   hint: Use -f if you really want to add them.
//
// — the wrong problem, with a remedy (force the user's files into BOS) that
// must never be taken. A repository that ignores the directory is not its
// owner; the save is refused by naming what is actually wrong.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { commitScoped } from "../../src/lib/gitfs/store";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

test("a directory its enclosing repository ignores is refused by name", async () => {
  const { dir, cleanup } = useTestDataDir("commit-scoped-enclosing");
  try {
    // A checkout that ignores data/, with an uninitialised user-apps inside it.
    const checkout = join(dir, "checkout");
    const spec = join(checkout, "data", "user-apps", "items", "widget", "spec");
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(checkout, ".gitignore"), "data/\n");
    git(checkout, ["init", "-q"]);
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-q", "-m", "init"]);
    writeFileSync(join(spec, "spec.md"), "# Widget\n");

    await expect(commitScoped(spec, "spec: write spec.md")).rejects.toThrow(/not inside its own git repository/);
    expect(git(checkout, ["log", "--oneline"]).split("\n")).toHaveLength(1);
  } finally {
    await cleanup();
  }
});

test("a directory inside its own repository is committed, scoped to it", async () => {
  const { dir, cleanup } = useTestDataDir("commit-scoped-own");
  try {
    const repo = join(dir, "user-apps");
    const spec = join(repo, "items", "widget", "spec");
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(repo, "other.txt"), "untouched\n");
    git(repo, ["init", "-q"]);
    writeFileSync(join(spec, "spec.md"), "# Widget\n");

    await commitScoped(spec, "spec: write spec.md");
    expect(git(repo, ["log", "-1", "--pretty=%s"])).toBe("spec: write spec.md");
    expect(git(repo, ["show", "--name-only", "--pretty=", "HEAD"])).toBe("items/widget/spec/spec.md");
  } finally {
    await cleanup();
  }
});
