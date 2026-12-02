// Reproduction: `mountCoupled` took a SYMLINK at the mount point for a mount.
//
// It decides "already mounted" by looking for `.git` at the mount point and
// asking that checkout its branch:
//
//     const mounted = await fs.access(path.join(dst, ".git"))…
//     if (mounted) { cur = git rev-parse --abbrev-ref HEAD (in dst); if (cur === branch) return; }
//
// Both follow a symlink. A data clone's `user-apps` can be one — the canonical
// data dir has `user-apps -> ../../bos-marketplace`, and `cp -a` copies it; an
// absolute one resolves as it did in the source, and since 2026-10-29 the
// clone keeps a relative one faithful too (clone-escaping-links.test.mjs). If
// the checkout it reaches is on the preview's branch, mountCoupled returned at
// once: the preview's "own" user-apps WAS the canonical checkout, and every
// write the preview made went into the user's real repository.
//
// A mount is a worktree directory, never a link: a link at the mount point is
// removed (only the link — never what it points at) and the worktree created.
//
//   node --test tests/supervisor/mount-not-through-a-link.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync, lstatSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

makeSupervisorEnv("mount-link-");
const { mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");

/** A coupled repository — the canonical checkout — with one commit on `main`. */
function canonicalRepo() {
  const root = mkdtempSync(join(tmpdir(), "mount-link-repo-"));
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "README.md"), "canonical\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

test("a link at the mount point to the canonical checkout ON the preview's branch is not a mount — never returned as one", async () => {
  const root = canonicalRepo();
  const branch = "bos/testfixture-mountlink";
  // The canonical checkout is on the preview's branch — Alex's bos-marketplace
  // checkout sits on feature branches as a matter of course.
  git(root, ["checkout", "-q", "-b", branch]);
  const clone = mkdtempSync(join(tmpdir(), "mount-link-clone-"));
  const dst = join(clone, "user-marketplaces", "user-apps");
  mkdirSync(join(clone, "user-marketplaces"));
  symlinkSync(root, dst);

  // Git refuses to check out one branch in two worktrees, so the honest outcome
  // here is an error — not a "mount" that is the canonical repository itself.
  await assert.rejects(mountCoupled({ id: "store", root, kind: "spec-store" }, dst, branch));
  assert.equal(existsSync(dst) && lstatSync(dst).isSymbolicLink(), false, "the mount point is still a link to the canonical checkout");
  // What the link pointed at is untouched.
  assert.equal(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), branch);
  assert.equal(existsSync(join(root, "README.md")), true);
});

test("a link at the mount point to a checkout on another branch is replaced by a real worktree of the branch", async () => {
  const root = canonicalRepo();
  const branch = "bos/testfixture-mountother";
  const clone = mkdtempSync(join(tmpdir(), "mount-link-clone-"));
  const dst = join(clone, "user-marketplaces", "user-apps");
  mkdirSync(join(clone, "user-marketplaces"));
  symlinkSync(root, dst);
  await mountCoupled({ id: "store", root, kind: "spec-store" }, dst, branch);
  assert.equal(lstatSync(dst).isSymbolicLink(), false);
  assert.equal(git(dst, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), branch);
  assert.equal(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main", "the canonical checkout moved");
  mkdirSync(join(dst, "x"));
});
