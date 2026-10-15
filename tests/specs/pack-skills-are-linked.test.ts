// REPRODUCTION: an installed method pack COPIES its skills instead of
// symlinking them.
//
// 035 made one rule for an installed item: install copies nothing. A skill of
// an installed item is a symlink through `data/system/<id>`, so the item's own
// repository stays the single source of truth, `git pull` in that repo is
// visible immediately, and uninstall is one `rm`. `data/skills` on the live box
// shows both contracts side by side:
//
//   okf-bundle-schema -> ../system/okf-knowledge-base/skills/okf-bundle-schema
//   bmad-agent-architect            (a real directory: 36 of them, copied)
//
// A method pack is an ordinary marketplace item with a `method/` facet, so its
// skills should link exactly like any other item's. They do not, and the reason
// is a path mismatch rather than a decision: `seedOneKind` decides link-vs-copy
// with `itemLinkResolvesTo(itemId, itemPath)`, and `seedPackBundledSkills`
// passes the PACK ROOT (`<item>/method`) as `itemPath`. `data/system/<id>`
// resolves to the ITEM root, never to the facet inside it, so the check is
// always false and every pack silently takes the copy path. The link target it
// would have written is wrong for the same reason — `../system/<id>/skills/<x>`,
// where a pack's skills live at `method/skills/<x>`.
//
// What copies cost, both already paid here: a pack skill deleted from the pack
// lingered in data/skills as a "stale skill" nobody could explain, and 36
// copied skills survived an uninstall the symlinked ones did not.
//
// The BUILT-IN pack keeps copying, deliberately — see the second test.
//
//   npm run test:unit -- tests/specs/pack-skills-are-linked.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, symlinkSync, lstatSync, readlinkSync, existsSync, readFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { seedPackBundledSkills } from "../../src/system/marketplace/install/bundledAssets";

/** A method pack shipped as a marketplace ITEM: `items/<id>/method/skills/…`,
 *  installed by the one symlink `data/system/<id>` -> the item. */
function installPackItem(dataDir: string, id: string, skills: string[]): { itemPath: string; packRoot: string } {
  const itemPath = join(dataDir, "user-apps", "items", id);
  const packRoot = join(itemPath, "method");
  for (const s of skills) {
    mkdirSync(join(packRoot, "skills", s), { recursive: true });
    writeFileSync(join(packRoot, "skills", s, "SKILL.md"), `---\nname: ${s}\n---\n\nBody of ${s}.\n`);
  }
  mkdirSync(join(dataDir, "system"), { recursive: true });
  symlinkSync(itemPath, join(dataDir, "system", id));
  return { itemPath, packRoot };
}

test("an installed pack's skills are symlinked through the item, not copied", async () => {
  const { dir, cleanup } = useTestDataDir("pack-skills-linked");
  try {
    const { packRoot } = installPackItem(dir, "bmad", ["bmad-prd", "bmad-ux"]);
    mkdirSync(join(dir, "skills"), { recursive: true });

    const result = await seedPackBundledSkills(packRoot, "bmad", "1.0.0", dir);
    expect(result.failures, "seeding must not fail").toEqual([]);

    for (const s of ["bmad-prd", "bmad-ux"]) {
      const dest = join(dir, "skills", s);
      expect(lstatSync(dest).isSymbolicLink(), `${s} must be a symlink, not a copy`).toBe(true);
      // Relative and through the ITEM link, so the whole thing survives the
      // item moving and uninstall stays one `rm`.
      expect(readlinkSync(dest)).toBe(join("..", "system", "bmad", "method", "skills", s));
      // …and it actually resolves to the pack's file.
      expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain(`Body of ${s}.`);
    }
  } finally {
    cleanup();
  }
});

test("the pack's own repository stays the single source of truth", async () => {
  // The point of linking rather than copying: editing the pack is immediately
  // live, with no reconcile pass and no second copy to go stale.
  const { dir, cleanup } = useTestDataDir("pack-skills-live");
  try {
    const { packRoot } = installPackItem(dir, "bmad", ["bmad-prd"]);
    mkdirSync(join(dir, "skills"), { recursive: true });
    await seedPackBundledSkills(packRoot, "bmad", "1.0.0", dir);

    writeFileSync(join(packRoot, "skills", "bmad-prd", "SKILL.md"), "---\nname: bmad-prd\n---\n\nEdited in the pack.\n");
    expect(readFileSync(join(dir, "skills", "bmad-prd", "SKILL.md"), "utf8")).toContain("Edited in the pack.");
  } finally {
    cleanup();
  }
});

test("the BUILT-IN pack still copies — a data/ symlink may not point into a version's source", async () => {
  // spec-kit lives at `seed/method-packs/spec-kit`, inside the checkout. `data/`
  // is shared across code versions by the Supervisor, so a link from
  // data/skills into one version's source tree would dangle the moment that
  // version is gone. No item link exists for it, and copy-with-provenance
  // remains the right contract.
  const { dir, cleanup } = useTestDataDir("pack-skills-builtin");
  try {
    const packRoot = join(dir, "not-an-item", "spec-kit");
    mkdirSync(join(packRoot, "skills", "spec-kit-driver"), { recursive: true });
    writeFileSync(join(packRoot, "skills", "spec-kit-driver", "SKILL.md"), "---\nname: spec-kit-driver\n---\n\nDrive it.\n");
    mkdirSync(join(dir, "skills"), { recursive: true });

    await seedPackBundledSkills(packRoot, "spec-kit", "1.0.0", dir);

    const dest = join(dir, "skills", "spec-kit-driver");
    expect(existsSync(dest), "the built-in pack's skill is still seeded").toBe(true);
    expect(lstatSync(dest).isSymbolicLink(), "…as a copy, because there is no item to link through").toBe(false);
  } finally {
    cleanup();
  }
});

test("uninstalling the item takes the pack's skill links with it", async () => {
  // The other half of the contract, and the one the copies failed: 36 copied
  // bmad skills outlived an uninstall and had to be deleted by hand, while the
  // symlinked ones vanished with their item. `removeItemSkillLinks` matches on
  // the link TEXT prefix `../system/<id>`, so a facet-depth target
  // (`../system/<id>/method/skills/<x>`) is covered by the same sweep — but
  // "covered by the same sweep" is a claim about a string comparison, so it is
  // checked rather than reasoned about.
  const { dir, cleanup } = useTestDataDir("pack-skills-uninstall");
  try {
    const { packRoot } = installPackItem(dir, "bmad", ["bmad-prd", "bmad-ux"]);
    mkdirSync(join(dir, "skills"), { recursive: true });
    // A skill the USER owns, copied and unrelated: it must survive.
    mkdirSync(join(dir, "skills", "mine"), { recursive: true });
    writeFileSync(join(dir, "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n\nMine.\n");

    await seedPackBundledSkills(packRoot, "bmad", "1.0.0", dir);
    const { removeItemSkillLinks } = await import("../../src/system/marketplace/install/bundledAssets");
    await removeItemSkillLinks("bmad", dir);

    expect(existsSync(join(dir, "skills", "bmad-prd")), "the pack's links are gone").toBe(false);
    expect(existsSync(join(dir, "skills", "bmad-ux"))).toBe(false);
    expect(existsSync(join(dir, "skills", "mine")), "the user's own skill is untouched").toBe(true);
  } finally {
    cleanup();
  }
});

test("an existing COPY migrates to a link when it is untouched, and is kept when edited", async () => {
  // What happens on the deployments that already have copies. seedOneKind's
  // provenance logic decides: byte-identical to what was installed migrates to
  // the link representation; a locally-edited one is preserved and reported as
  // a conflict rather than silently replaced by a link to the pack's version.
  // This is the pre-existing migration path for items — the fix just makes
  // packs reach it — so what matters is that a pack's copies now travel it.
  const { dir, cleanup } = useTestDataDir("pack-skills-migrate");
  try {
    const { packRoot } = installPackItem(dir, "bmad", ["untouched", "edited"]);
    mkdirSync(join(dir, "skills"), { recursive: true });

    // Pass 1, in COPY mode: pretend this deployment predates the fix by
    // seeding through a pack root with no item link.
    const orphanRoot = join(dir, "pretend-not-installed");
    mkdirSync(join(orphanRoot, "skills"), { recursive: true });
    for (const s of ["untouched", "edited"]) {
      mkdirSync(join(orphanRoot, "skills", s), { recursive: true });
      writeFileSync(join(orphanRoot, "skills", s, "SKILL.md"), `---\nname: ${s}\n---\n\nBody of ${s}.\n`);
    }
    await seedPackBundledSkills(orphanRoot, "bmad", "1.0.0", dir);
    expect(lstatSync(join(dir, "skills", "untouched")).isSymbolicLink(), "pass 1 copies").toBe(false);

    // The user edits one of them.
    writeFileSync(join(dir, "skills", "edited", "SKILL.md"), "---\nname: edited\n---\n\nMy own words.\n");

    // Pass 2, now that the pack IS an installed item.
    const result = await seedPackBundledSkills(packRoot, "bmad", "1.0.0", dir);

    expect(lstatSync(join(dir, "skills", "untouched")).isSymbolicLink(), "the untouched copy becomes a link").toBe(true);
    expect(lstatSync(join(dir, "skills", "edited")).isSymbolicLink(), "the edited one is NOT silently replaced").toBe(false);
    expect(readFileSync(join(dir, "skills", "edited", "SKILL.md"), "utf8")).toContain("My own words.");
    expect(result.conflicts.map((c) => c.id), "and the user is asked about it").toContain("edited");
  } finally {
    cleanup();
  }
});
