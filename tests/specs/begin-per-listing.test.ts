// REGRESSION I INTRODUCED: one Supervisor round trip per store listing.
//
// Making item discovery branch-aware (`listItemStores(branch)`) added a
// `supervisorBeginOrThrow(branch)` call to resolve the branch's data clone. It
// is correct and it is on a hot path: `listStores(branch)` is reached from
// `getStore` -> `resolveInStore` (every spec file op), from `methodFor`, and
// once per `specTree`/`listSpecifications`. Every one of those became an HTTP
// call to the Supervisor, and `begin` is not a lookup — it MOUNTS the branch's
// coupled repos, which is git work.
//
// The deployed box's own counters, before and after that change shipped:
//
//   2026-09-14   0 begin requests
//   2026-09-15   0
//   2026-09-16   2459     <- the change
//   2026-09-17   5319
//
// It never produced a wrong answer, which is why it took a log to notice. This
// pins the cost instead: a listing asks the Supervisor once, not once per
// caller, and a clone that goes away is still noticed.
//
//   npm run test:unit -- tests/specs/begin-per-listing.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { listStores } from "../../src/lib/specs/stores";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import { setBranchScope } from "../../src/lib/specs/branch-scope";

/** The user's marketplace (071: `user-marketplaces/<id>`, mounted at the same
 *  place in a branch's data clone). */
const MARKETPLACE = "own";

/** 071: only a branch tied to a marketplace has one mounted in its clone, so
 *  only such a branch sends item discovery to the Supervisor at all. */
async function marketplaceBranch(branch: string): Promise<string> {
  await setBranchScope(branch, { kind: "marketplace-item", marketplaceId: MARKETPLACE });
  return branch;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

function initUserApps(root: string): string {
  const apps = join(root, "user-marketplaces", MARKETPLACE);
  mkdirSync(apps, { recursive: true });
  git(apps, ["init", "-q", "-b", "main"]);
  writeFileSync(
    join(apps, "marketplace.json"),
    JSON.stringify({ id: MARKETPLACE, name: "My Apps", version: "1.0.0", items: [] }, null, 2),
  );
  git(apps, ["add", "-A"]);
  git(apps, ["commit", "-q", "-m", "init"]);
  return apps;
}

/** A Supervisor that COUNTS how often it is asked to begin the branch. */
function countingSupervisor(dataDir: string): { begins: () => number; restore: () => void } {
  const prevUrl = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  const realFetch = global.fetch;
  let n = 0;
  global.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/__supervisor/begin")) {
      n += 1;
      return new Response(JSON.stringify({ ok: true, branch: "x", worktree: "/unused", dataDir }), { status: 200 });
    }
    throw new Error(`unexpected fetch in test: ${String(input)}`);
  }) as typeof fetch;
  return {
    begins: () => n,
    restore: () => {
      if (prevUrl === undefined) delete process.env.BOS_SUPERVISOR_URL;
      else process.env.BOS_SUPERVISOR_URL = prevUrl;
      global.fetch = realFetch;
    },
  };
}

const BRANCH = "bos/testfixture-begin-storm";

test("ten listings ask the Supervisor once, not ten times", async () => {
  const { dir, cleanup } = useTestDataDir("begin-per-listing");
  await marketplaceBranch(BRANCH);
  const clone = join(dir, "preview-data");
  initUserApps(dir);
  const cloneApps = initUserApps(clone);
  mkdirSync(join(cloneApps, "items", "follow-the-money", "spec"), { recursive: true });
  const sup = countingSupervisor(clone);
  __resetBeginMemoForTest();
  try {
    for (let i = 0; i < 10; i++) {
      const stores = await listStores(BRANCH);
      expect(stores.some((s) => s.id === "item-follow-the-money"), "the branch-only item is still found").toBe(true);
    }
    expect(sup.begins(), "the clone's location is asked for once and remembered").toBe(1);
  } finally {
    sup.restore();
    await cleanup();
  }
});

test("a clone that goes away is noticed — the cache holds a path, not a verdict", async () => {
  const { dir, cleanup } = useTestDataDir("begin-per-listing-evict");
  await marketplaceBranch(BRANCH);
  const clone = join(dir, "preview-data");
  initUserApps(dir);
  const cloneApps = initUserApps(clone);
  mkdirSync(join(cloneApps, "items", "follow-the-money", "spec"), { recursive: true });
  const sup = countingSupervisor(clone);
  __resetBeginMemoForTest();
  try {
    expect((await listStores(BRANCH)).some((s) => s.id === "item-follow-the-money")).toBe(true);

    // The branch is discarded: its data clone is gone. A memo that cached "this
    // branch has items HERE" would keep pointing at a deleted directory; the
    // real check is the directory itself, every time.
    rmSync(clone, { recursive: true, force: true });
    const after = await listStores(BRANCH);
    expect(after.some((s) => s.id === "item-follow-the-money"), "the vanished item is gone from the listing").toBe(false);
  } finally {
    sup.restore();
    await cleanup();
  }
});

test("a branch with no marketplace mount is asked about at most ONCE, not every listing", async () => {
  // A `bos-core` branch couples BOS's source and user-specs, never a
  // marketplace — so `items/` is legitimately absent. Treating that as "my
  // cached location must be stale" would re-ask the Supervisor on every single
  // listing, which is the storm, aimed at the branches most likely to be active.
  const { dir, cleanup } = useTestDataDir("begin-per-listing-uncoupled");
  const clone = join(dir, "preview-data");
  initUserApps(dir);
  mkdirSync(clone, { recursive: true }); // a real clone, with NO marketplace in it
  await setBranchScope("bos/testfixture-core-only", { kind: "bos-core" });
  const sup = countingSupervisor(clone);
  __resetBeginMemoForTest();
  try {
    for (let i = 0; i < 5; i++) await listStores("bos/testfixture-core-only");
    // 071: a branch whose scope couples no marketplace is never asked at all —
    // its scope already says there is nothing of the user's mounted to find.
    expect(sup.begins(), "a bos-core branch has no marketplace to look up").toBe(0);

    // The case that DOES ask — a marketplace branch whose clone (present) has
    // no mount of it — must still ask once, not re-ask on every listing.
    const mkBranch = await marketplaceBranch("bos/testfixture-mk-unmounted");
    for (let i = 0; i < 5; i++) await listStores(mkBranch);
    expect(sup.begins(), "asked once, and the answer remembered").toBe(1);
  } finally {
    sup.restore();
    await cleanup();
  }
});

test("each branch is resolved on its own, not shared", async () => {
  const { dir, cleanup } = useTestDataDir("begin-per-listing-branches");
  const clone = join(dir, "preview-data");
  initUserApps(dir);
  const cloneApps = initUserApps(clone);
  mkdirSync(join(cloneApps, "items"), { recursive: true });
  const sup = countingSupervisor(clone);
  __resetBeginMemoForTest();
  try {
    await listStores(await marketplaceBranch("bos/testfixture-one"));
    await listStores(await marketplaceBranch("bos/testfixture-two"));
    await listStores("bos/testfixture-one");
    expect(sup.begins(), "one lookup per BRANCH, and only the first time").toBe(2);
  } finally {
    sup.restore();
    await cleanup();
  }
});
