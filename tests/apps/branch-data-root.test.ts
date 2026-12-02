// Unit tests for branchDataRoot() (src/lib/devharness/branch-data-root.ts) and
// installItem()'s use of it.
//
// dataDir() is a per-process constant by design: base and every preview each
// have a fixed data root. So a write that belongs to a FEATURE BRANCH but is
// made from base has to be redirected into that branch's data clone — the same
// clone the Supervisor mounts the branch's marketplace worktree into (071: the
// marketplace the branch's scope names, under user-marketplaces/<id>).
// Without that redirect, item CONTENT (installItem) and item SPECS
// (dev/spec-fs.ts) disagree about where a branch's work goes, purely because
// one was written against dataDir() and the other against a resolved root.
//
// The redirect itself needs a live Supervisor, so what is asserted here are the
// three no-redirect cases (which are exactly the ones that must NOT throw or
// silently relocate) plus the fact that a branch-carrying install is no longer
// refused outright.
//   npm run test:unit -- tests/apps/branch-data-root.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { branchDataRoot } from "../../src/lib/devharness/branch-data-root";
import { installItem } from "../../src/lib/apps/store";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

const BRANCH = "bos/testfixture-some-feature";

/** 071: an item write on a branch goes to the marketplace the branch's scope
 *  names — a branch that is tied to none is refused. Recorded in THIS process's
 *  data root, where the branch was started. */
const tieBranchToOwn = () => setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "own" });

test("no branch resolves to this process's own data root", async () => {
  const { dir, cleanup } = useTestDataDir("branch-data-root-none");
  try {
    expect(await branchDataRoot()).toBe(dir);
    expect(await branchDataRoot("")).toBe(dir);
  } finally {
    await cleanup();
  }
});

test("inside a preview, a branch is still resolved via the Supervisor — never short-circuited to the local root", async () => {
  const { cleanup } = useTestDataDir("branch-data-root-preview");
  const prevLabel = process.env.BOS_VERSION_LABEL;
  const prevSup = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_VERSION_LABEL = "preview";
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:1"; // nothing listening
  try {
    // This used to short-circuit on BOS_VERSION_LABEL alone and return the
    // local root. The pin (which preview you are viewing) and the
    // conversation's active feature branch are INDEPENDENT — on bos/A's
    // preview with bos/B active, that silently committed bos/B's work onto
    // bos/A. Asking the Supervisor is the only way to get the right clone, so
    // an unreachable Supervisor must fail loudly rather than resolve locally.
    await expect(branchDataRoot("bos/testfixture-some-feature")).rejects.toThrow(/Supervisor request failed/i);
  } finally {
    if (prevLabel === undefined) delete process.env.BOS_VERSION_LABEL;
    else process.env.BOS_VERSION_LABEL = prevLabel;
    if (prevSup === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prevSup;
    await cleanup();
  }
});

test("with no Supervisor, a branch resolves to the live root — the branch is recorded by the git checkout, not by path", async () => {
  const { dir, cleanup } = useTestDataDir("branch-data-root-standalone");
  try {
    expect(await branchDataRoot("bos/testfixture-some-feature")).toBe(dir);
  } finally {
    await cleanup();
  }
});

test("a draft install carrying a branch is no longer refused, and lands under that root", async () => {
  const { dir, cleanup } = useTestDataDir("branch-data-root-install");
  const own = makeMarketplace(dir, "own");
  try {
    await tieBranchToOwn();
    // Previously this threw ("Cannot draft an install from the base version"),
    // which made the assistant's whole build-an-app flow unusable from base.
    const res = await installItem(
      { name: "Widget", files: { "app/index.html": "<!doctype html><title>w</title>" } },
      { draft: true, branch: "bos/testfixture-some-feature" },
    );
    expect(res.app?.name).toBe("Widget");
    expect(existsSync(join(own, "items", "widget", "app", "index.html"))).toBe(true);
    // The install symlink lands under the SAME root as the content — a split
    // between the two is what "half-landed install" would look like.
    expect(existsSync(join(dir, "system", "widget"))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("a branch install reports the branch and does NOT claim to be installed here", async () => {
  const { dir, cleanup } = useTestDataDir("branch-data-root-not-local");
  makeMarketplace(dir, "own");
  try {
    await tieBranchToOwn();
    // With no Supervisor the resolved root IS this root, so the install is
    // local and `branch` must be absent — otherwise every standalone install
    // would wrongly tell the user to go find a preview.
    const local = await installItem(
      { name: "Local Widget", files: { "app/index.html": "<!doctype html><title>l</title>" } },
      { draft: true, branch: "bos/testfixture-some-feature" },
    );
    expect(local.branch).toBeUndefined();
    expect(existsSync(join(dir, "system", "local-widget"))).toBe(true);
  } finally {
    await cleanup();
  }
});

// ── The redirect itself ───────────────────────────────────────────────────────
// Everything above covers the cases where NO redirect happens. The redirect is
// where both bugs found in review actually lived, so it is exercised here
// against a stub Supervisor: a real one is a whole process tree, but the only
// thing branchDataRoot needs from it is begin's `dataDir`, and the only thing
// that matters afterwards is that EVERY path an install touches follows it.

import { mkdirSync as mkdir, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { withStubSupervisor } from "./_stub-supervisor";

const gitLog = (repo: string) => execFileSync("git", ["-C", repo, "log", "--format=%s"], { encoding: "utf8" });

test("on base, a branch install lands entirely in the branch's clone — content, symlink and config together", async () => {
  const { dir, sibling, cleanup } = useTestDataDir("branch-data-root-redirect");
  const clone = sibling("clone");
  try {
    // The clone must already have the branch's marketplace mounted — the
    // install refuses otherwise rather than writing a branch's work into the
    // live directory. The live root has its own copy of that marketplace.
    const live = makeMarketplace(dir, "own");
    const mounted = makeMarketplace(clone, "own");
    await tieBranchToOwn();
    await withStubSupervisor(clone, async () => {
      expect(await branchDataRoot("bos/testfixture-some-feature")).toBe(clone);

      const res = await installItem(
        {
          name: "Redirected",
          files: {
            "app/index.html": "<!doctype html><title>r</title>",
            "config/settings.json": "{}",
          },
        },
        { draft: true, branch: "bos/testfixture-some-feature" },
      );

      // Reported as landing on the branch, so the caller does not register it
      // in a version that cannot serve it.
      expect(res.branch).toBe("bos/testfixture-some-feature");

      // Content, install symlink and seeded config all in the CLONE...
      expect(existsSync(join(mounted, "items", "redirected", "app", "index.html"))).toBe(true);
      expect(existsSync(join(clone, "system", "redirected"))).toBe(true);
      expect(existsSync(join(clone, "system", "config", "redirected"))).toBe(true);

      // ...and NOTHING in the live root. A split between the two is the
      // "half-landed install" this must never produce.
      expect(existsSync(join(live, "items", "redirected"))).toBe(false);
      expect(existsSync(join(dir, "system", "redirected"))).toBe(false);
      expect(existsSync(join(dir, "system", "config", "redirected"))).toBe(false);

      // The commit landed in the clone's marketplace repo, not the live one.
      expect(gitLog(mounted)).toContain("install item redirected");
      expect(gitLog(live)).not.toContain("install item redirected");
    });
  } finally {
    await cleanup();
  }
});

test("a branch install validates a service facet but does not start it — the branch's preview does that on boot", async () => {
  const { dir, sibling, cleanup } = useTestDataDir("branch-data-root-service");
  const clone = sibling("clone");
  try {
    makeMarketplace(dir, "own");
    const mounted = makeMarketplace(clone, "own");
    await tieBranchToOwn();
    await withStubSupervisor(clone, async () => {
      const manifest = { id: "svc-item", name: "Svc", version: "1.0.0", entry: "server.js", runtime: "node" };
      const res = await installItem(
        {
          name: "Svc Item",
          id: "svc-item",
          files: { "services/service.json": JSON.stringify(manifest), "services/server.js": "// noop\n" },
        },
        { draft: true, branch: "bos/testfixture-some-feature" },
      );
      expect(res.branch).toBe("bos/testfixture-some-feature");
      expect(res.service?.id).toBe("svc-item");
      // Validated from the clone, and no runtime state was written for it here:
      // registering it would run a preview's service against base's registry.
      expect(existsSync(join(mounted, "items", "svc-item", "services", "service.json"))).toBe(true);
      expect(existsSync(join(dir, "system", "config", "svc-item", "runtime.json"))).toBe(false);
    });
  } finally {
    await cleanup();
  }
});

test("a branch whose clone has no mount of its marketplace is refused, not written live", async () => {
  const { dir, sibling, cleanup } = useTestDataDir("branch-data-root-unmounted");
  const clone = sibling("nomount");
  try {
    const live = makeMarketplace(dir, "own");
    await tieBranchToOwn();
    mkdir(clone, { recursive: true }); // clone exists but the branch's marketplace is NOT mounted
    await withStubSupervisor(clone, async () => {
      // 071: which marketplace must be mounted is the branch scope's answer, so the
      // mount is checked where an ITEM is written (itemWriteTarget), not when the root is resolved.
      expect(await branchDataRoot("bos/testfixture-some-feature")).toBe(clone);
      await expect(
        installItem({ name: "Nope", files: { "app/index.html": "<!doctype html>" } }, { draft: true, branch: "bos/testfixture-some-feature" }),
      ).rejects.toThrow(/not mounted/i);
      expect(existsSync(join(live, "items", "nope"))).toBe(false);
      expect(existsSync(join(clone, "user-marketplaces", "own", "items", "nope"))).toBe(false);
    });
  } finally {
    await cleanup();
  }
});

test("updating an ALREADY-INSTALLED item on a branch is not refused as a foreign source", async () => {
  const { dir, sibling, cleanup } = useTestDataDir("branch-data-root-reinstall");
  const clone = sibling("reclone");
  try {
    const live = makeMarketplace(dir, "own");
    const mounted = makeMarketplace(clone, "own");

    // The item is already installed in BASE, the normal state for anything the
    // user is iterating on.
    await installItem({ name: "Workflows", id: "workflows", files: { "app/index.html": "<!doctype html><title>v1</title>" } });
    expect(existsSync(join(dir, "system", "workflows"))).toBe(true);
    await tieBranchToOwn();

    // A data clone inherits base's system/ symlinks VERBATIM, and they are
    // absolute — so the clone's link for this item points back into base. This
    // is what prod actually looks like.
    mkdir(join(clone, "system"), { recursive: true });
    symlinkSync(join(live, "items", "workflows"), join(clone, "system", "workflows"));

    await withStubSupervisor(clone, async () => {
      // Comparing absolute paths, this read as "already installed from a
      // different source (/base/user-marketplaces/own/items/workflows)" and refused —
      // permanently, since uninstalling in base leaves the clone's link intact.
      // It is the same item, just its pre-branch copy.
      const res = await installItem(
        { name: "Workflows", id: "workflows", files: { "app/index.html": "<!doctype html><title>v2</title>" } },
        { draft: true, branch: "bos/testfixture-some-feature" },
      );
      expect(res.branch).toBe("bos/testfixture-some-feature");
      expect(readFileSync(join(mounted, "items", "workflows", "app", "index.html"), "utf8")).toContain("v2");
      // The clone's link is repointed at the clone's own copy, so the branch's
      // preview serves the branch's content rather than base's.
      const target = readlinkSync(join(clone, "system", "workflows"));
      expect(target).toBe(join(mounted, "items", "workflows"));
    });
  } finally {
    await cleanup();
  }
});

test("a genuinely different source for the same id is still refused", async () => {
  const { dir, sibling, cleanup } = useTestDataDir("branch-data-root-real-conflict");
  const clone = sibling("conflictclone");
  try {
    makeMarketplace(dir, "own");
    makeMarketplace(clone, "own");
    await tieBranchToOwn();
    // Same id, but owned by a marketplace clone — a real collision the flat
    // system/ namespace cannot represent, and the guard must still catch it.
    const foreign = join(dir, "marketplace", "somemkt", "items", "workflows");
    mkdir(foreign, { recursive: true });
    mkdir(join(clone, "system"), { recursive: true });
    symlinkSync(foreign, join(clone, "system", "workflows"));

    await withStubSupervisor(clone, async () => {
      await expect(
        installItem(
          { name: "Workflows", id: "workflows", files: { "app/index.html": "<!doctype html>" } },
          { draft: true, branch: "bos/testfixture-some-feature" },
        ),
      ).rejects.toThrow(/already installed from a different source/i);
    });
  } finally {
    await cleanup();
  }
});
