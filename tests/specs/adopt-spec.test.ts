// Adopting a marketplace item's spec forks it into the user's OWN marketplace —
// a new item in one of the user's marketplaces with a spec/ facet — on the
// active feature branch (071: the one the branch is tied to).
//
// REPRODUCTION (2026-10-15, production, user "swon" with a fresh, local-only
// user-specs): adopting "Falling Blocks" ran
//
//     await fs.cp(src, path.join(userSpecRoot(), destId), { recursive: true });
//     await commitAll(userSpecRoot(), `adopt ${item.name} from ${manifest.name}`);
//
// — a raw copy to the ROOT of user-specs, committed straight onto its master.
// Since 037 a store's top level holds only Projects (dirs with project.json),
// so Build Studio's scan skipped `user-specs/falling-blocks/` as a "legacy loose
// dir": the spec was on disk, committed, and invisible. The user adopted again
// and got an equally invisible `falling-blocks-2`. It also bypassed the rule
// every other spec write follows: a writable store is written on a feature
// branch.
//
// Adoption is a fork the user owns (028), and the user's own items live in
// their marketplaces (071: `user-marketplaces/<id>`, was the one `user-apps`)
// — so an adopted spec becomes an item there, through the ONE
// item-creation path (createItemSpec → installItem), exactly like Build
// Studio's "New app" and the agent's app_spec_create.
//
//   npm run test:unit -- tests/specs/adopt-spec.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { adoptSpec } from "../../src/lib/marketplace/client";
import { specTree } from "../../src/lib/specs/pipeline";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { registerClone } from "../fixtures/registered-marketplace";

const BRANCH = "bos/testfixture-adopt";
const MARKETPLACE = "testfixture-market";
const ITEM = "falling-blocks";
/** The user's OWN marketplace the fork lands in (071). */
const OWN = "own";

/** 071: the fork is created in the marketplace BRANCH is tied to — so the data
 *  dir has one, and the branch is scoped to it as dev_branch_request records.
 *  Returns its root. */
async function ownMarketplace(dataDir: string): Promise<string> {
  const root = makeMarketplace(dataDir, OWN);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: OWN });
  return root;
}

/** A registered marketplace clone with one item whose spec/ facet holds a
 *  feature's worth of artifacts, one of them nested. */
function layOutMarketplace(dataDir: string, files: Record<string, string | Buffer> = {}): string {
  const root = join(dataDir, "marketplace", MARKETPLACE);
  const specDir = join(root, "items", ITEM, "spec");
  mkdirSync(join(specDir, "e2e"), { recursive: true });
  const all: Record<string, string | Buffer> = {
    "spec.md": "# Falling Blocks\n\nA block-stacking game.\n",
    "plan.md": "# Plan\n",
    "e2e/001-play.spec.ts": "// e2e\n",
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) writeFileSync(join(specDir, rel), content);
  writeFileSync(
    join(root, "marketplace.json"),
    JSON.stringify({
      id: MARKETPLACE,
      name: "Fixture Market",
      version: "0.1.0",
      items: [{ id: ITEM, name: "Falling Blocks", spec: { path: `items/${ITEM}/spec`, version: "0.0.0" } }],
    }),
  );
  registerClone(dataDir, MARKETPLACE);
  return join(root, "items", ITEM);
}

test("adopting forks the item's whole spec folder into a new item in the user's marketplace", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-fork");
  try {
    const own = await ownMarketplace(dir);
    layOutMarketplace(dir);
    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    expect(adopted.id).toBe(ITEM);
    // 092: the adopted one-spec folder becomes the new app's first feature.
    expect(adopted.specPath).toBe(`item-${ITEM}/001-${ITEM}/spec.md`);

    const spec = join(own, "items", ITEM, "specs", `001-${ITEM}`);
    expect(readFileSync(join(spec, "spec.md"), "utf8")).toContain("A block-stacking game.");
    expect(readFileSync(join(spec, "plan.md"), "utf8")).toBe("# Plan\n");
    expect(readFileSync(join(spec, "e2e", "001-play.spec.ts"), "utf8")).toBe("// e2e\n");
    expect(existsSync(join(dir, "system", ITEM)), "installed by its one link (035)").toBe(true);

    // Nothing lands in user-specs any more.
    const userSpecs = join(dir, "specs", "user-specs");
    const loose = existsSync(userSpecs) ? readdirSync(userSpecs).filter((e) => e.startsWith(ITEM)) : [];
    expect(loose).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("the adopted spec is visible in the spec tree — what Build Studio renders", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-visible");
  try {
    await ownMarketplace(dir);
    layOutMarketplace(dir);
    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    const group = (await specTree()).find((g) => g.path === adopted.storePath);
    expect(group, `no tree group at ${adopted.storePath}`).toBeTruthy();
    expect(group?.owner).toBe("item");
    expect(JSON.stringify(group?.children ?? [])).toContain("spec.md");
  } finally {
    await cleanup();
  }
});

test("adopting without a feature branch is refused, and writes nothing", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-nobranch");
  try {
    const own = await ownMarketplace(dir);
    layOutMarketplace(dir);
    await expect(adoptSpec(MARKETPLACE, ITEM, {})).rejects.toThrow(/feature branch/i);
    expect(existsSync(join(own, "items", ITEM))).toBe(false);
    expect(existsSync(join(dir, "specs", "user-specs", ITEM))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("when the marketplace original is installed, the fork gets its own id", async () => {
  // One id, one install link: the fork cannot share the original's.
  const { dir, cleanup } = useTestDataDir("adopt-spec-installed");
  try {
    const own = await ownMarketplace(dir);
    const original = layOutMarketplace(dir);
    mkdirSync(join(dir, "system"), { recursive: true });
    symlinkSync(original, join(dir, "system", ITEM));

    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    expect(adopted.id).toBe(`${ITEM}-2`);
    expect(existsSync(join(own, "items", `${ITEM}-2`, "specs", `001-${ITEM}-2`, "spec.md"))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("a spec file that is not UTF-8 text is adopted byte-for-byte", async () => {
  // It used to be refused by name, because installItem took file contents as
  // strings only and decoding binary as UTF-8 would corrupt it. Since 055 D-3
  // item files are text OR bytes, so a spec's diagram travels with it intact.
  const { dir, cleanup } = useTestDataDir("adopt-spec-binary");
  try {
    const own = await ownMarketplace(dir);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3]);
    layOutMarketplace(dir, { "diagram.png": png });
    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    expect(readFileSync(join(own, "items", adopted.id, "specs", `001-${adopted.id}`, "diagram.png")).equals(png)).toBe(true);
  } finally {
    await cleanup();
  }
});

test("an item without a spec facet cannot be adopted", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-nospec");
  try {
    await ownMarketplace(dir);
    layOutMarketplace(dir);
    const manifestPath = join(dir, "marketplace", MARKETPLACE, "marketplace.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.items.push({ id: "no-spec", name: "No Spec", app: { entrypoint: `items/${ITEM}/spec`, runtime: "iframe" } });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(adoptSpec(MARKETPLACE, "no-spec", { branch: BRANCH })).rejects.toThrow(/no adoptable spec/i);
  } finally {
    await cleanup();
  }
});
