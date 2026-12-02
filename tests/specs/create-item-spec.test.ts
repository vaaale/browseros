// Unit tests for createItemSpec() (src/lib/specs/create.ts) — the decision
// point that routes a marketplace item's spec into the item itself (via the
// same installItem() chokepoint app/service code goes through) instead of
// the centralized user-specs store. Covers: a brand-new item comes into
// existence with just a spec, id collisions de-dupe, an existing spec is
// never silently overwritten, and the new item is immediately visible
// through the same discovery chain item-stores.test.ts already covers.
//   npm run test:unit -- tests/specs/create-item-spec.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, readFileSync, mkdirSync, writeFileSync, symlinkSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { createItemSpec } from "../../src/lib/specs/create";
import { listStores } from "../../src/lib/specs/stores";
import { specTree } from "../../src/lib/specs/pipeline";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

// createItemSpec is branch-gated like every other spec write (038-user-apps-
// branch-coupling): an item's spec lives in one of the user's marketplaces, a
// branch-coupled repo.
const BRANCH = "bos/testfixture-test-feature";

/** The user's marketplace the items are created in (071). */
const MARKETPLACE = "own";

/** 071: an item lives in one of the user's marketplaces, and an item write on a
 *  branch lands in the marketplace that branch is tied to — so the data dir
 *  gets one, and BRANCH is scoped to it (as dev_branch_request records it).
 *  Returns the marketplace's root. */
async function ownMarketplace(dataDir: string): Promise<string> {
  const root = makeMarketplace(dataDir, MARKETPLACE);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: MARKETPLACE });
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("creates a brand-new item from just a spec — symlinked, committed, no code required", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-new");
  try {
    const marketplace = await ownMarketplace(dir);
    const { id, path } = await createItemSpec({ name: "My Widget", specBody: "# My Widget\n\nDoes widget things.\n", branch: BRANCH });
    expect(id).toBe("my-widget");
    // 092: an app is a project of numbered features; its spec is the first.
    expect(path).toBe("item-my-widget/001-my-widget/spec.md");

    const itemPath = join(marketplace, "items", "my-widget");
    expect(existsSync(join(itemPath, "specs", "001-my-widget", "spec.md"))).toBe(true);
    expect(readFileSync(join(itemPath, "specs", "001-my-widget", "spec.md"), "utf8")).toContain("Does widget things.");
    expect(existsSync(join(dir, "system", "my-widget"))).toBe(true); // installed (035)

    const log = git(marketplace, ["log", "--oneline"]);
    expect(log).toContain("install item my-widget");
  } finally {
    await cleanup();
  }
});

test("de-dupes a colliding auto-generated id", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-dedupe");
  try {
    await ownMarketplace(dir);
    const first = await createItemSpec({ name: "Notes", specBody: "# Notes\n", branch: BRANCH });
    const second = await createItemSpec({ name: "Notes", specBody: "# Notes (2)\n", branch: BRANCH });
    expect(first.id).toBe("notes");
    expect(second.id).toBe("notes-2");
  } finally {
    await cleanup();
  }
});

test("never overwrites an item's spec: an existing app's id makes its next feature (092)", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-refuse");
  try {
    const marketplace = await ownMarketplace(dir);
    await createItemSpec({ name: "Gadget", id: "gadget", specBody: "# Gadget v1\n", branch: BRANCH });
    const next = await createItemSpec({ name: "Gadget", id: "gadget", specBody: "# Gadget v2\n", branch: BRANCH });
    expect(next).toEqual({ id: "gadget", path: "item-gadget/002-gadget/spec.md", created: "feature" });
    expect(readFileSync(join(marketplace, "items", "gadget", "specs", "001-gadget", "spec.md"), "utf8")).toBe("# Gadget v1\n");
    // An app that IS one spec (another method's) still refuses: tests/specs/speckit-apps.test.ts.
  } finally {
    await cleanup();
  }
});

test("a newly created item spec is immediately visible via listStores/specTree", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-visible");
  try {
    await ownMarketplace(dir);
    await createItemSpec({ name: "Sprocket", specBody: "# Sprocket\n", branch: BRANCH });

    const stores = await listStores();
    const store = stores.find((s) => s.id === "item-sprocket");
    expect(store).toBeTruthy();
    expect(store?.owner).toBe("item");
    expect(store?.writable).toBe(true);

    const tree = await specTree();
    expect(tree.find((g) => g.path === "item-sprocket")).toBeTruthy();
  } finally {
    await cleanup();
  }
});

test("rejects an id that would traverse outside the marketplace's items/", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-traversal");
  try {
    await ownMarketplace(dir);
    await expect(createItemSpec({ name: "Evil", id: "../../../../tmp/pwned", specBody: "# x\n", branch: BRANCH })).rejects.toThrow(/invalid item id/i);
    await expect(createItemSpec({ name: "Evil", id: "..", specBody: "# x\n", branch: BRANCH })).rejects.toThrow(/invalid item id/i);
    // Nothing must have been written outside the sandboxed test dataDir.
    expect(existsSync(join(dir, "..", "pwned"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("refuses a reserved item id before writing or committing anything", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-reserved");
  try {
    const marketplace = await ownMarketplace(dir);
    await expect(createItemSpec({ name: "Config", id: "config", specBody: "# x\n", branch: BRANCH })).rejects.toThrow(/reserved item id/i);
    expect(existsSync(join(marketplace, "items", "config"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("refuses an id already installed from a marketplace, without writing a shadow copy", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-marketplace-collision");
  try {
    const marketplace = await ownMarketplace(dir);
    // Lay out a marketplace-sourced item (no spec facet yet) and install it via symlink.
    const marketplaceItemPath = join(dir, "marketplace", "acme", "items", "gadget");
    mkdirSync(join(marketplaceItemPath, "app"), { recursive: true });
    writeFileSync(join(marketplaceItemPath, "app", "index.html"), "<!doctype html>");
    mkdirSync(join(dir, "system"), { recursive: true });
    symlinkSync(marketplaceItemPath, join(dir, "system", "gadget"));

    await expect(createItemSpec({ name: "Gadget", id: "gadget", specBody: "# Gadget\n", branch: BRANCH })).rejects.toThrow(/already installed from a marketplace/i);
    // No shadow directory should have been created in the user's own marketplace.
    expect(existsSync(join(marketplace, "items", "gadget"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("concurrent creates for the same name never clobber — both succeed with distinct ids", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-concurrent");
  try {
    const marketplace = await ownMarketplace(dir);
    const [a, b] = await Promise.all([
      createItemSpec({ name: "Race", specBody: "# Race A\n", branch: BRANCH }),
      createItemSpec({ name: "Race", specBody: "# Race B\n", branch: BRANCH }),
    ]);
    expect(a.id).not.toBe(b.id);
    expect([a.id, b.id].sort()).toEqual(["race", "race-2"]);
    const bodyFor = (id: string) => readFileSync(join(marketplace, "items", id, "specs", `001-${id}`, "spec.md"), "utf8");
    // Each create keeps ITS OWN body, whichever id it won: which of the two
    // reaches "race" first is a race, so the id says nothing about the body.
    expect(bodyFor(a.id)).toContain("Race A");
    expect(bodyFor(b.id)).toContain("Race B");
  } finally {
    await cleanup();
  }
});

test("concurrent creates for the SAME explicit id: one creates the app, the other its next feature — nothing clobbered", async () => {
  // Serialized on the id: the second observes the first's app, so under a
  // method whose apps are projects (092) it becomes the app's next feature.
  const { dir, cleanup } = useTestDataDir("create-item-spec-concurrent-explicit-id");
  try {
    const marketplace = await ownMarketplace(dir);
    const results = await Promise.all([
      createItemSpec({ name: "Shared", id: "shared", specBody: "# Shared A\n", branch: BRANCH }),
      createItemSpec({ name: "Shared", id: "shared", specBody: "# Shared B\n", branch: BRANCH }),
    ]);
    expect(results.map((r) => r.created).sort()).toEqual(["app", "feature"]);
    const bodies = ["001-shared", "002-shared"].map((f) => readFileSync(join(marketplace, "items", "shared", "specs", f, "spec.md"), "utf8"));
    expect(bodies.sort()).toEqual(["# Shared A\n", "# Shared B\n"]);
  } finally {
    await cleanup();
  }
});

test("createItemSpec is refused with no active feature branch, writing nothing", async () => {
  const { dir, cleanup } = useTestDataDir("create-item-spec-branch-gate");
  try {
    const marketplace = await ownMarketplace(dir);
    await expect(
      createItemSpec({ name: "Ungated", specBody: "# Ungated\n" }),
    ).rejects.toThrow(/needs an active feature branch/i);
    // The gate must run BEFORE any write or commit — app_spec_create reaches
    // the marketplace through installItem(), not spec-fs, so spec-fs's own
    // prepareWrite gate never sees it. This was the one hole left in the rule.
    expect(existsSync(join(marketplace, "items", "ungated"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("an existing spec folder without the method's primary artifact is refused — it would be invisible", async () => {
  // specFiles is how an ADOPTED spec arrives (028): a whole folder, as-is. One
  // with no spec.md would install fine and then never be discovered.
  const { dir, cleanup } = useTestDataDir("create-item-spec-no-primary");
  try {
    const marketplace = await ownMarketplace(dir);
    await expect(createItemSpec({ name: "Loose", specFiles: { "plan.md": "# Plan\n" }, branch: BRANCH })).rejects.toThrow(
      /spec\.md/,
    );
    expect(existsSync(join(marketplace, "items", "loose"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("at most one of specBody and specFiles; with neither, the app's name is its spec's title", async () => {
  // 087: "neither" used to be refused, so Build Studio's "New app" wrote a
  // `# <name>` body itself — which has no place under a method whose work is in
  // sections (OpenSpec). Creation now decides that, in the one creation path.
  const { dir, cleanup } = useTestDataDir("create-item-spec-one-source");
  try {
    const marketplace = await ownMarketplace(dir);
    await expect(
      createItemSpec({ name: "Both", specBody: "# a\n", specFiles: { "spec.md": "# b\n" }, branch: BRANCH }),
    ).rejects.toThrow(/at most one/i);
    const { id } = await createItemSpec({ name: "Neither", branch: BRANCH });
    expect(readFileSync(join(marketplace, "items", id, "specs", `001-${id}`, "spec.md"), "utf8")).toBe("# Neither\n");
  } finally {
    await cleanup();
  }
});
