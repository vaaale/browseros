// A draft folder that stops being a feature leaf stays in Build Studio's tree,
// with its files — found by e2e/037's editing test once 058 made its earlier
// steps fast enough to reach the rename.
//
//   npm run test:unit -- tests/specs/draft-loose-files-visible.test.ts
//
// The draft overlay grafted only FEATURE LEAVES — a changed file was shown iff
// some ancestor directly contained spec.md on the branch:
//
//   for (let i = parts.length - 1; i > 0; i--) { if (leafDirs.has(candidate)) ... }
//
// so renaming a draft's spec.md (Build Studio's own Rename) left every file in
// that folder on the branch and in none of the tree: the user's renamed file
// disappeared, together with its folder. Base draws the same folder as a plain
// "dir"; the draft overlay now does too.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { specTree } from "../../src/lib/specs/pipeline";
import { specsRoot } from "../../src/os/specs-dir";
import type { SpecTreeNode } from "../../src/lib/specs/types";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const flat = (nodes: SpecTreeNode[]): SpecTreeNode[] => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);

test("a draft whose spec.md was renamed still shows its folder and files, on its branch", async () => {
  const { cleanup } = useTestDataDir("draft-loose-files-visible");
  try {
    await specTree(); // seeds the stores
    const repo = path.join(specsRoot(), "user-specs");
    const base = git(repo, "symbolic-ref", "--short", "HEAD");
    const branch = "bos/testfixture-loose-files";
    git(repo, "checkout", "-q", "-b", branch);
    mkdirSync(path.join(repo, "proj", "001-drafted"), { recursive: true });
    writeFileSync(path.join(repo, "proj", "001-drafted", "spec.md"), "# Drafted\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "draft");
    git(repo, "mv", "proj/001-drafted/spec.md", "proj/001-drafted/spec-renamed.md");
    git(repo, "commit", "-q", "-m", "rename");
    // A file at the store ROOT is drawn by neither base nor the overlay.
    writeFileSync(path.join(repo, "notes.md"), "root\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "root file");
    git(repo, "checkout", "-q", base);

    const nodes = flat(await specTree());
    const file = nodes.find((n) => n.path === "user-specs/proj/001-drafted/spec-renamed.md");
    expect(file, "the renamed file is in the tree").toMatchObject({ type: "file", branch });
    expect(nodes.find((n) => n.path === "user-specs/proj/001-drafted")).toMatchObject({ type: "dir" });
    expect(nodes.some((n) => n.path === "user-specs/notes.md")).toBe(false);
  } finally {
    await cleanup();
  }
});

test("a loose draft file under a folder that is a feature on base joins that folder, not a duplicate of it", async () => {
  const { cleanup } = useTestDataDir("draft-loose-under-base-feature");
  try {
    await specTree(); // seeds the stores
    const repo = path.join(specsRoot(), "user-specs");
    const base = git(repo, "symbolic-ref", "--short", "HEAD");
    mkdirSync(path.join(repo, "proj", "001-based"), { recursive: true });
    writeFileSync(path.join(repo, "proj", "project.json"), JSON.stringify({ label: "Proj" }) + "\n");
    writeFileSync(path.join(repo, "proj", "001-based", "spec.md"), "# Based\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base feature");
    const branch = "bos/testfixture-loose-base";
    git(repo, "checkout", "-q", "-b", branch);
    git(repo, "mv", "proj/001-based/spec.md", "proj/001-based/renamed.md");
    git(repo, "commit", "-q", "-m", "rename");
    git(repo, "checkout", "-q", base);

    const nodes = flat(await specTree());
    expect(nodes.filter((n) => n.path === "user-specs/proj/001-based")).toHaveLength(1);
    expect(nodes.find((n) => n.path === "user-specs/proj/001-based/renamed.md")).toMatchObject({ type: "file", branch });
  } finally {
    await cleanup();
  }
});
