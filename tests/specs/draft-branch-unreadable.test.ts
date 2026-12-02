// A draft branch git cannot read is left out of Build Studio's tree WITH its
// cause logged — and the rest of the tree, other drafts included, still loads
// (found by 057 T059, taking pipeline.ts out of the lint BASELINE).
//
//   npm run test:unit -- tests/specs/draft-branch-unreadable.test.ts
//
// pipeline.ts read every draft with `.catch(() => [])`:
//
//   const changed = await draftChangedFiles(storeRoot, branch).catch(() => [] as string[]);
//
// so a branch git could not read looked exactly like a branch that changed
// nothing — it vanished from the sidebar and nothing anywhere said why.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { specTree } from "../../src/lib/specs/pipeline";
import { specsRoot } from "../../src/os/specs-dir";
import type { SpecTreeNode } from "../../src/lib/specs/types";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const paths = (nodes: SpecTreeNode[]): string[] => nodes.flatMap((n) => [n.path, ...paths(n.children ?? [])]);

test("an unreadable draft branch is logged and left out; a readable one is listed", async () => {
  const { cleanup } = useTestDataDir("draft-branch-unreadable");
  try {
    await specTree(); // seeds the stores
    const repo = path.join(specsRoot(), "user-specs");
    const base = git(repo, "symbolic-ref", "--short", "HEAD");
    git(repo, "checkout", "-q", "-b", "bos/testfixture-good");
    mkdirSync(path.join(repo, "proj", "001-drafted"), { recursive: true });
    writeFileSync(path.join(repo, "proj", "001-drafted", "spec.md"), "# Drafted\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "draft");
    git(repo, "checkout", "-q", base);
    // A branch whose commit is not in the repository: listed, unreadable.
    mkdirSync(path.join(repo, ".git", "refs", "heads", "bos"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "refs", "heads", "bos", "testfixture-broken"), `${"0".repeat(39)}1\n`);

    const { result: tree, records } = await captureLogs(() => specTree());
    expect(paths(tree)).toContain("user-specs/proj/001-drafted");
    const logged = records.find((r) => r.level === "error" && (r.data as { branch?: string } | undefined)?.branch === "bos/testfixture-broken");
    expect(logged, "the unreadable branch is logged with its cause").toBeTruthy();
    expect(String((logged?.err as Error | undefined)?.message ?? "")).toMatch(/git/i);
  } finally {
    await cleanup();
  }
});
