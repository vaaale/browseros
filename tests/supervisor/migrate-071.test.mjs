// The one-time move of `data/user-apps` to `data/user-marketplaces/user-apps`
// (071, US6, FR-080) — with REAL git, because every way this goes wrong lives
// at a boundary a fixture would fake: a linked worktree whose `.git` file
// points at the old path, an absolute install link a `cp -a` copied into a data
// clone, a branch scope written before marketplaces had ids.
//
//   node --test tests/supervisor/migrate-071.test.mjs
//
// The migration has NO precondition on open branches (Clarify Q2): refusing
// would leave BOS running with every app of the user's treated as third-party
// until the branches were closed. So an open branch's mounted worktree is moved
// and repaired like everything else, and a rerun after a failure finishes the
// job instead of skipping it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./_helpers.mjs";
import { migrateUserMarketplaces } from "../../tools/migrate/071-user-marketplaces.mjs";

const OPEN = "bos/testfixture-open-app";

/** canonical data with a user-apps repo, two data clones and a code worktree,
 *  laid out the way a running deployment has them. */
function layout() {
  const root = mkdtempSync(join(tmpdir(), "migrate-071-"));
  const C = join(root, "data");
  const K = join(root, "clones");
  const W = join(root, "worktrees");
  const apps = join(C, "user-apps");
  mkdirSync(join(apps, "items", "notes", "app"), { recursive: true });
  writeFileSync(join(apps, "items", "notes", "app", "index.html"), "<p>notes</p>");
  writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ id: "mine", name: "Mine", items: [] }));
  git(apps, ["init", "-q", "-b", "main"]);
  git(apps, ["add", "-A"]);
  git(apps, ["commit", "-q", "-m", "init"]);
  mkdirSync(join(C, "system"), { recursive: true });
  symlinkSync(join(apps, "items", "notes"), join(C, "system", "notes"));
  writeFileSync(
    join(C, "system", "branch-scopes.json"),
    JSON.stringify({ [OPEN]: { kind: "marketplace-item", itemId: "notes" }, "bos/testfixture-core": { kind: "bos-core" } }, null, 2),
  );

  // Clone A: the open branch's preview — user-apps is a MOUNTED WORKTREE, and
  // its install link was retargeted into the clone's own mount.
  const A = join(K, "bos", "testfixture-open-app");
  mkdirSync(join(A, "system"), { recursive: true });
  git(apps, ["worktree", "add", "-q", "-b", OPEN, join(A, "user-apps")]);
  symlinkSync(join(A, "user-apps", "items", "notes"), join(A, "system", "notes"));

  // Clone B: a bos-core branch — user-apps is a plain `cp -a` copy, and its
  // install link still points into CANONICAL data, byte for byte.
  const B = join(K, "bos", "testfixture-core");
  mkdirSync(join(B, "system"), { recursive: true });
  cpSync(apps, join(B, "user-apps"), { recursive: true, verbatimSymlinks: true });
  symlinkSync(join(apps, "items", "notes"), join(B, "system", "notes"));

  // The open branch's CODE worktree carries a convenience link to its clone.
  const wt = join(W, "bos", "testfixture-open-app");
  mkdirSync(join(wt, "data"), { recursive: true });
  symlinkSync(join(A, "user-apps"), join(wt, "data", "user-apps"));

  return { root, C, K, W, A, B, wt, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const run = (l) => migrateUserMarketplaces({ canonicalData: l.C, clonesDir: l.K, worktreesDir: l.W });
const resolved = (link) => realpathSync(link);

test("everything moves, open branch included, and a second run changes nothing", async () => {
  const l = layout();
  try {
    await run(l);
    const repo = join(l.C, "user-marketplaces", "user-apps");

    // Canonical: moved, still the same repository.
    assert.equal(existsSync(join(l.C, "user-apps")), false);
    assert.equal(git(repo, ["log", "--format=%s", "-1"]), "init");

    // Clone A's worktree: moved, still a working worktree OF the moved repo,
    // still on its branch — a commit there is visible from the main repo.
    const wa = join(l.A, "user-marketplaces", "user-apps");
    assert.equal(existsSync(join(l.A, "user-apps")), false);
    assert.equal(git(wa, ["rev-parse", "--abbrev-ref", "HEAD"]), OPEN);
    writeFileSync(join(wa, "items", "notes", "app", "index.html"), "<p>edited on the branch</p>");
    git(wa, ["commit", "-q", "-am", "branch edit"]);
    assert.equal(git(repo, ["log", "--format=%s", "-1", OPEN]), "branch edit");

    // Clone B's copy: moved.
    assert.equal(existsSync(join(l.B, "user-marketplaces", "user-apps", "items", "notes")), true);

    // Every install link resolves into the new layout — canonical's into
    // canonical, A's into A's own mount, B's (which pointed at canonical) into
    // canonical's new path. Absolute stays absolute.
    assert.equal(resolved(join(l.C, "system", "notes")), realpathSync(join(repo, "items", "notes")));
    assert.equal(resolved(join(l.A, "system", "notes")), realpathSync(join(wa, "items", "notes")));
    assert.equal(resolved(join(l.B, "system", "notes")), realpathSync(join(repo, "items", "notes")));
    assert.ok(readlinkSync(join(l.B, "system", "notes")).startsWith("/"));

    // The marketplace-item scope names its marketplace; nothing else changed.
    const scopes = JSON.parse(readFileSync(join(l.C, "system", "branch-scopes.json"), "utf8"));
    assert.deepEqual(scopes[OPEN], { kind: "marketplace-item", itemId: "notes", marketplaceId: "user-apps" });
    assert.deepEqual(scopes["bos/testfixture-core"], { kind: "bos-core" });

    // The code worktree's stale convenience link is gone (provisioning makes
    // the new one).
    assert.equal(existsSync(join(l.wt, "data", "user-apps")), false);

    // Idempotent.
    const second = await run(l);
    assert.equal(second.changed, false);
    assert.equal(git(repo, ["log", "--format=%s", "-1", OPEN]), "branch edit");
  } finally {
    l.cleanup();
  }
});

test("a fresh install with nothing to migrate does nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "migrate-071-empty-"));
  try {
    const r = await migrateUserMarketplaces({ canonicalData: join(root, "data"), clonesDir: join(root, "clones"), worktreesDir: join(root, "wt") });
    assert.equal(r.changed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a step that fails names itself, and the next run finishes the job", async () => {
  const l = layout();
  const cloneParent = join(l.B);
  try {
    chmodSync(cloneParent, 0o555); // B's user-apps cannot be renamed out
    await assert.rejects(run(l), (err) => {
      assert.match(err.message, /testfixture-core/);
      return true;
    });
    // Canonical is consistent either way: it is a repository at exactly one of
    // the two paths, never half-moved.
    const atNew = existsSync(join(l.C, "user-marketplaces", "user-apps", ".git"));
    const atOld = existsSync(join(l.C, "user-apps", ".git"));
    assert.ok(atNew !== atOld, "the canonical repository is at exactly one path");

    chmodSync(cloneParent, 0o755);
    await run(l);
    assert.equal(existsSync(join(l.B, "user-apps")), false);
    assert.equal(existsSync(join(l.B, "user-marketplaces", "user-apps", "items", "notes")), true);
    assert.equal(resolved(join(l.B, "system", "notes")), realpathSync(join(l.C, "user-marketplaces", "user-apps", "items", "notes")));
  } finally {
    chmodSync(cloneParent, 0o755);
    l.cleanup();
  }
});

test("both paths existing is refused rather than guessed at", async () => {
  const l = layout();
  try {
    mkdirSync(join(l.C, "user-marketplaces", "user-apps"), { recursive: true });
    await assert.rejects(run(l), /both/);
    assert.equal(existsSync(join(l.C, "user-apps", ".git")), true, "nothing was moved");
  } finally {
    l.cleanup();
  }
});

// Canonical `data/user-apps` can be a LINK to a checkout outside the data dir
// (`data/user-apps -> ../../bos-marketplace` on a developer's machine). The
// migration read every linked user-apps as "a data clone's link to canonical,
// holding no content of its own" and DELETED it — on canonical data that is the
// user's whole marketplace gone from BOS, their checkout orphaned. Canonical's
// link is MOVED: same target, re-expressed so it still resolves from its new,
// deeper place.
test("a canonical user-apps that is a link to a checkout elsewhere is moved as a link, never deleted", async () => {
  const root = mkdtempSync(join(tmpdir(), "migrate-071-linked-"));
  try {
    const C = join(root, "data");
    const checkout = join(root, "own-checkout");
    mkdirSync(join(checkout, "items", "notes", "app"), { recursive: true });
    writeFileSync(join(checkout, "items", "notes", "app", "index.html"), "<p>notes</p>");
    git(checkout, ["init", "-q", "-b", "main"]);
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-q", "-m", "init"]);
    mkdirSync(join(C, "system"), { recursive: true });
    symlinkSync(join("..", "own-checkout"), join(C, "user-apps"));
    // The install link names the item THROUGH the user-apps link, as install made it.
    symlinkSync(join(C, "user-apps", "items", "notes"), join(C, "system", "notes"));

    const first = await migrateUserMarketplaces({ canonicalData: C, clonesDir: join(root, "clones"), worktreesDir: join(root, "worktrees") });
    assert.equal(first.changed, true);
    assert.equal(existsSync(join(C, "user-apps")), false);
    const moved = join(C, "user-marketplaces", "user-apps");
    assert.equal(realpathSync(moved), realpathSync(checkout), "the new link leads to the same checkout");
    assert.equal(existsSync(join(checkout, "items", "notes", "app", "index.html")), true, "the checkout is untouched");
    assert.equal(readlinkSync(join(C, "system", "notes")), join(moved, "items", "notes"));
    assert.equal(realpathSync(join(C, "system", "notes")), realpathSync(join(checkout, "items", "notes")));

    const second = await migrateUserMarketplaces({ canonicalData: C, clonesDir: join(root, "clones"), worktreesDir: join(root, "worktrees") });
    assert.equal(second.changed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
