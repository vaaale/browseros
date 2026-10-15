// Adopting a marketplace item's spec forks it into the user's OWN marketplace —
// a new item in user-apps with a spec/ facet — on the active feature branch.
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
// user-apps — so an adopted spec becomes a user-apps item, through the ONE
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

const BRANCH = "bos/testfixture-adopt";
const MARKETPLACE = "testfixture-market";
const ITEM = "falling-blocks";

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
  return join(root, "items", ITEM);
}

test("adopting forks the item's whole spec folder into a new user-apps item", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-fork");
  try {
    layOutMarketplace(dir);
    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    expect(adopted.id).toBe(ITEM);
    expect(adopted.specPath).toBe(`item-${ITEM}/spec.md`);

    const spec = join(dir, "user-apps", "items", ITEM, "spec");
    expect(readFileSync(join(spec, "spec.md"), "utf8")).toContain("A block-stacking game.");
    expect(readFileSync(join(spec, "plan.md"), "utf8")).toBe("# Plan\n");
    expect(readFileSync(join(spec, "e2e", "001-play.spec.ts"), "utf8")).toBe("// e2e\n");
    expect(existsSync(join(dir, "system", ITEM)), "installed by its one link (035)").toBe(true);

    // Nothing lands in user-specs any more.
    const userSpecs = join(dir, "specs", "user-specs");
    const loose = existsSync(userSpecs) ? readdirSync(userSpecs).filter((e) => e.startsWith(ITEM)) : [];
    expect(loose).toEqual([]);
  } finally {
    cleanup();
  }
});

test("the adopted spec is visible in the spec tree — what Build Studio renders", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-visible");
  try {
    layOutMarketplace(dir);
    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    const group = (await specTree()).find((g) => g.path === adopted.storePath);
    expect(group, `no tree group at ${adopted.storePath}`).toBeTruthy();
    expect(group?.owner).toBe("item");
    expect(JSON.stringify(group?.children ?? [])).toContain("spec.md");
  } finally {
    cleanup();
  }
});

test("adopting without a feature branch is refused, and writes nothing", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-nobranch");
  try {
    layOutMarketplace(dir);
    await expect(adoptSpec(MARKETPLACE, ITEM, {})).rejects.toThrow(/feature branch/i);
    expect(existsSync(join(dir, "user-apps", "items", ITEM))).toBe(false);
    expect(existsSync(join(dir, "specs", "user-specs", ITEM))).toBe(false);
  } finally {
    cleanup();
  }
});

test("when the marketplace original is installed, the fork gets its own id", async () => {
  // One id, one install link: the fork cannot share the original's.
  const { dir, cleanup } = useTestDataDir("adopt-spec-installed");
  try {
    const original = layOutMarketplace(dir);
    mkdirSync(join(dir, "system"), { recursive: true });
    symlinkSync(original, join(dir, "system", ITEM));

    const adopted = await adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH });
    expect(adopted.id).toBe(`${ITEM}-2`);
    expect(existsSync(join(dir, "user-apps", "items", `${ITEM}-2`, "spec", "spec.md"))).toBe(true);
  } finally {
    cleanup();
  }
});

test("a spec file that is not UTF-8 text is refused by name, before anything is written", async () => {
  // installItem takes file contents as strings; decoding binary as UTF-8 would
  // silently corrupt it. Refusing names the file instead.
  const { dir, cleanup } = useTestDataDir("adopt-spec-binary");
  try {
    layOutMarketplace(dir, { "diagram.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3]) });
    await expect(adoptSpec(MARKETPLACE, ITEM, { branch: BRANCH })).rejects.toThrow(/diagram\.png/);
    expect(existsSync(join(dir, "user-apps", "items", ITEM))).toBe(false);
  } finally {
    cleanup();
  }
});

test("an item without a spec facet cannot be adopted", async () => {
  const { dir, cleanup } = useTestDataDir("adopt-spec-nospec");
  try {
    layOutMarketplace(dir);
    const manifestPath = join(dir, "marketplace", MARKETPLACE, "marketplace.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.items.push({ id: "no-spec", name: "No Spec", app: { entrypoint: `items/${ITEM}/spec`, runtime: "iframe" } });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(adoptSpec(MARKETPLACE, "no-spec", { branch: BRANCH })).rejects.toThrow(/no adoptable spec/i);
  } finally {
    cleanup();
  }
});
