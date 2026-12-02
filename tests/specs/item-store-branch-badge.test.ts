// REPRODUCTION: "the branch is showing for all repos in the BS tree".
//
// Every item of a marketplace lives in the SAME repository (071: one of the
// user's marketplaces, `user-marketplaces/<id>` — here `own`). Once that
// repo is coupled to a feature branch, "this store is on branch X" is literally
// true of every item in it — so a row that reports the branch it was read
// through reports it on all of them at once. Eleven items, eleven badges, for a
// change that concerns exactly one.
//
// The scope already records which item the branch is FOR
// (`{ kind: "marketplace-item", marketplaceId, itemId: "agentic-text-editor" }`). Nothing read
// it, so the tree could not tell the item being worked on from its ten
// neighbours.
//   npm run test:unit -- tests/specs/item-store-branch-badge.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, symlinkSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { specTree } from "../../src/lib/specs/pipeline";
import type { SpecTreeNode } from "../../src/lib/specs/types";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

/** The user's marketplace every item here lives in (071). */
const MARKETPLACE = "own";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** An installed local item with a spec facet — the 035 symlink is what makes it
 *  installed, and item-stores.ts is what turns it into a store. */
function installItem(dataDir: string, id: string): void {
  const itemPath = join(dataDir, "user-marketplaces", MARKETPLACE, "items", id);
  mkdirSync(join(itemPath, "spec"), { recursive: true });
  writeFileSync(join(itemPath, "spec", "spec.md"), `# ${id}\n\nA spec for ${id}.\n`);
  mkdirSync(join(dataDir, "system"), { recursive: true });
  symlinkSync(itemPath, join(dataDir, "system", id));
}

function scope(dataDir: string, branch: string, s: unknown): void {
  mkdirSync(join(dataDir, "system"), { recursive: true });
  writeFileSync(join(dataDir, "system", "branch-scopes.json"), JSON.stringify({ [branch]: s }, null, 2));
}

/** EVERY badged row, items and directory-scanned stores alike. */
function rowsWithLiveBranch(tree: SpecTreeNode[]): string[] {
  return tree.filter((g) => g.liveBranch).map((g) => g.path).sort();
}

/** Only the ITEM rows. The claims below are about items — "no item is badged"
 *  is a different statement from "nothing is badged", and conflating them is
 *  what made two of these tests depend on whether the spec stores happened to
 *  be seeded in this worker yet: with `user-specs` absent they passed, with it
 *  present they failed, and which one you got depended on test ORDER. */
function itemsWithLiveBranch(tree: SpecTreeNode[]): string[] {
  return tree.filter((g) => g.liveBranch && g.owner === "item").map((g) => g.path).sort();
}

test("a marketplace branch badges the item it is FOR — not every item sharing the repo", async () => {
  const { dir: dataDir, cleanup } = useTestDataDir("item-branch-badge");
  try {
    const apps = makeMarketplace(dataDir, MARKETPLACE);
    writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ items: [] }, null, 2));
    for (const id of ["agentic-text-editor", "lunar-lander", "terminal"]) installItem(dataDir, id);
    git(apps, ["add", "-A"]);
    git(apps, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "items"]);

    const branch = "bos/testfixture-agentic-editor-appearance";
    scope(dataDir, branch, { kind: "marketplace-item", marketplaceId: MARKETPLACE, itemId: "agentic-text-editor" });

    const tree = await specTree(branch);
    const badged = rowsWithLiveBranch(tree);

    // Over EVERY row, not just the items: a marketplace-item branch claims that
    // one item and nothing else — not user-specs, and not its ten neighbours in
    // the same marketplace repo.
    expect(badged, "only the item the branch is scoped to carries the branch").toEqual([
      "item-agentic-text-editor",
    ]);

    // The row the user is working in must still SAY the branch — the whole point
    // of the badge is that a marketplace change branches that marketplace and
    // nothing else, so this is the only row that can report it at all.
    const worked = tree.find((g) => g.path === "item-agentic-text-editor");
    expect(worked?.liveBranch).toBe(branch);
    // ...and it is carried on the synthetic row too, which is what the sidebar
    // actually draws (item groups are flattened under one "User Apps" heading).
    expect(worked?.children?.[0]?.liveBranch).toBe(branch);
  } finally {
    await cleanup();
  }
});

test("a bos-core branch badges no item at all", async () => {
  const { dir: dataDir, cleanup } = useTestDataDir("item-branch-badge");
  try {
    const apps = makeMarketplace(dataDir, MARKETPLACE);
    writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ items: [] }, null, 2));
    installItem(dataDir, "lunar-lander");
    git(apps, ["add", "-A"]);
    git(apps, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "items"]);

    // BOS's own source + user-specs. No marketplace is coupled, so no item is on
    // this branch and claiming otherwise is simply false.
    scope(dataDir, "bos/testfixture-core-change", { kind: "bos-core" });
    const tree = await specTree("bos/testfixture-core-change");
    expect(itemsWithLiveBranch(tree), "no ITEM is on a bos-core branch").toEqual([]);
    // …and the store that IS on it says so. Asserting "nothing is badged" here
    // was wrong — it happened to hold only while `user-specs` had not been
    // seeded — and it hid the actual rule: a bos-core branch couples user-specs,
    // which is the one row that can report it.
    expect(rowsWithLiveBranch(tree)).toEqual(["user-specs"]);
  } finally {
    await cleanup();
  }
});

test("an UNSCOPED branch does not pretend to know which item it is for", async () => {
  const { dir: dataDir, cleanup } = useTestDataDir("item-branch-badge");
  try {
    const apps = makeMarketplace(dataDir, MARKETPLACE);
    writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ items: [] }, null, 2));
    for (const id of ["lunar-lander", "terminal"]) installItem(dataDir, id);
    git(apps, ["add", "-A"]);
    git(apps, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "items"]);

    // No scope recorded. 071: an unscoped branch couples NO marketplace (before
    // 071 the unscoped fallback coupled user-apps), so no item is on it — and
    // even when every item was, none was distinguishable: badging all of them is
    // the noise this test exists to prevent, and badging one would be a guess.
    // Say nothing.
    scope(dataDir, "bos/testfixture-other", { kind: "bos-core" });
    const tree = await specTree("bos/testfixture-legacy-no-scope");
    expect(itemsWithLiveBranch(tree), "no item can be singled out without an itemId").toEqual([]);
    // The unscoped fallback claims user-specs and nothing else — same as
    // bos-core.
    expect(rowsWithLiveBranch(tree)).toEqual(["user-specs"]);
  } finally {
    await cleanup();
  }
});
