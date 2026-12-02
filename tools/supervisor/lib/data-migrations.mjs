import { CANONICAL_DATA, CLONES, WORKTREES, FEATURE_BRANCH_PREFIX } from "./config.mjs";
import { git } from "./gitutil.mjs";
import { slog } from "./log.mjs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { migrateUserMarketplaces, relinkItems } from "../../migrate/071-user-marketplaces.mjs";
import { migrateAppAssociations } from "../../migrate/086-app-associations.mjs";
import { migrateSpeckitRepositories } from "../../migrate/090-speckit-repositories.mjs";
import { migrateSpeckitApps } from "../../migrate/092-speckit-apps.mjs";
import { pruneDanglingItemSkillLinks } from "../../../src/system/marketplace/install/item-skill-links.mjs";

// One-time data migrations the Supervisor runs at startup, BEFORE anything that
// touches the data they move (supervisor.mjs). The Supervisor owns canonical
// data, every data clone and every code worktree, so it is the one process
// that can move all of them consistently.

/** A file only code from 071 on carries — present in a branch's tree means the
 *  branch can read the new layout. */
export const MIGRATION_MARKER = "tools/migrate/071-user-marketplaces.mjs";

/**
 * 071: `data/user-apps` → `data/user-marketplaces/user-apps`, everywhere.
 *
 * When it moved anything, also names every open feature branch whose CODE
 * predates 071 (design, Resolved question 1): its preview still looks for
 * `data/user-apps`, so its apps break until the branch is updated from base.
 * Accepted as a documented step — but never a silent one.
 */
export async function runDataMigrations() {
  const { changed } = await migrateUserMarketplaces({
    canonicalData: CANONICAL_DATA,
    clonesDir: CLONES,
    worktreesDir: WORKTREES,
    log: (m) => slog("info", "migrate", m),
  });
  // 086: what the user chose (which app opens a file type or an event) moves into
  // one configuration, in canonical data and every clone. After 071, which moves the
  // marketplace these apps live in; before anything reads either file.
  const associations = await migrateAppAssociations({ canonicalData: CANONICAL_DATA, clonesDir: CLONES, log: (m) => slog("info", "migrate", m) });
  // 090: a registered repository on spec-kit's earlier layout keeps it, bound
  // to the flavor that is that layout (`spec-kit-bos`); `spec-kit` reads
  // upstream's layout now. Before anything resolves a store's method.
  const speckit = await migrateSpeckitRepositories({ canonicalData: CANONICAL_DATA, clonesDir: CLONES, log: (m) => slog("info", "migrate", m) });
  // 092: an app of spec-kit · BOS is a project of numbered features — each
  // app's one spec (`spec/`) becomes its first feature (`specs/001-<app>/`), in
  // every checkout of the user's marketplaces, committed in each. After 071,
  // which moved those marketplaces; before anything lists an app's specs.
  const apps = await migrateSpeckitApps({ canonicalData: CANONICAL_DATA, clonesDir: CLONES, log: (m) => slog("info", "migrate", m) });
  // An item repository can advance outside BOS. Repair its derived install
  // links before Turbopack sees them, including the restored preview clones.
  let retiredSkills = false;
  for (const root of [CANONICAL_DATA, ...(await cloneRoots())]) {
    const removed = await pruneDanglingItemSkillLinks(root);
    if (removed.length) {
      retiredSkills = true;
      slog("info", "migrate", `${root}: removed retired item skill links: ${removed.join(", ")}`);
    }
  }
  const predating = [];
  if (changed) {
    const branches = (await git(["branch", "--list", `${FEATURE_BRANCH_PREFIX}*`, "--format=%(refname:short)"]))
      .split("\n").map((l) => l.trim()).filter(Boolean);
    for (const branch of branches) {
      // `ls-tree` prints the path when the branch's tree has it and nothing
      // when it does not — an absence is an answer, not an error.
      if (await git(["ls-tree", "--name-only", branch, "--", MIGRATION_MARKER])) continue;
      predating.push(branch);
      slog("warn", "migrate", `branch ${branch} predates 071: its preview still looks for data/user-apps, so its apps will not load there until the branch is updated from base`, { branch });
    }
  }
  return { changed: changed || associations.changed || speckit.changed || apps.changed || retiredSkills, predating };
}

async function cloneRoots() {
  const dir = path.join(CLONES, "bos");
  try {
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.endsWith(".provisioning"))
      .map((e) => path.join(dir, e.name));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

/**
 * 071 FR-107: after `app_move`, point every data clone's install link that
 * still leads to the item's OLD canonical folder at its new one. The same
 * relinking the migration does — `relinkItems` — so the two cannot disagree
 * about what "leads into" means.
 *
 * Both paths must be inside the user's marketplaces in canonical data: this
 * rewrites links, and must not be a way to point them anywhere else.
 */
export async function relinkMovedItem(from, to) {
  const root = path.join(CANONICAL_DATA, "user-marketplaces") + path.sep;
  for (const p of [from, to]) {
    if (typeof p !== "string" || !path.resolve(p).startsWith(root)) {
      throw new Error(`relink: ${p} is not inside ${root} — only an item of the user's marketplaces can be relinked`);
    }
  }
  return relinkItems({ dataDirs: await cloneRoots(), moves: [{ from: path.resolve(from), to: path.resolve(to) }], log: (m) => slog("info", "migrate", m) });
}
