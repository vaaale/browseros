import "server-only";
import { dataDir } from "@/os/data-dir";
import { logger } from "@/lib/logging/server-logger";
import { supervisorEnabled, supervisorBeginOrThrow } from "./supervisor";
import { getBranchScope, describeBranchScope } from "@/lib/specs/branch-scope";
import { listWritableMarketplaces, marketplaceOfItem, type WritableMarketplace } from "@/lib/marketplace/writable";

const COMPONENT = "devharness.branch-data-root";

// Where a WRITE that belongs to a feature branch must land.
//
// `dataDir()` is a per-process constant by design (src/os/data-dir.ts): each
// running version — base and every preview — has its own fixed data root. A
// preview's root IS its branch's data clone, so anything written there already
// belongs to that branch. BASE's root is the live, canonical one, so a write
// that belongs to a feature branch must be redirected into that branch's clone
// instead — the same clone the Supervisor mounts the branch's marketplace
// worktree into (coupled-repos.mjs's coupledReposFor).
//
// This exists so the user can stay on BASE for the whole of a piece of work —
// authoring specs AND building apps — and only switch to the preview at the end
// to test the built candidate. Without it, item CONTENT writes (installItem)
// and item SPEC writes (dev/spec-fs.ts) would disagree about where a feature
// branch's work goes, purely because one of them happened to be written against
// `dataDir()` and the other against a resolved root.

/**
 * The data root that writes for `branch` must target.
 *
 * - No branch: this process's own root (an unbranded, live write).
 * - Under the Supervisor: THAT branch's data clone, resolved by asking the
 *   Supervisor. This is deliberately not special-cased for previews. A preview
 *   asking for its OWN branch gets back its own root (the Supervisor hands out
 *   the same absolute path it launched the preview with), so the common case is
 *   unchanged — but a preview asking for a DIFFERENT branch gets that branch's
 *   clone, which is the correct answer and the reason the short-circuit that
 *   used to live here was removed. The pin (which preview you are viewing) and
 *   the conversation's active feature branch are independent: you can be on
 *   bos/A's preview with bos/B active, and short-circuiting on
 *   BOS_VERSION_LABEL alone silently committed bos/B's work onto bos/A.
 *
 * Throws rather than silently returning the live root when a branch was asked
 * for but cannot be resolved: quietly writing a branch's work into the live
 * directory is the exact failure this indirection exists to prevent.
 */
export async function branchDataRoot(branch?: string): Promise<string> {
  if (!branch) return dataDir();
  if (!supervisorEnabled()) {
    // Standalone dev: there is no clone to redirect into, so the branch is
    // recorded by the git checkout itself rather than by path. This is the same
    // rule dev/spec-fs.ts follows — the branch REQUIREMENT is unconditional,
    // only the ROUTING depends on the Supervisor.
    return dataDir();
  }
  const { dataDir: clone } = await supervisorBeginOrThrow(branch);
  if (!clone) {
    throw new Error(`Supervisor returned no data clone for branch "${branch}"; refusing to write its content to the live data directory.`);
  }
  logger().debug(COMPONENT, "resolved branch data root", { branch, clone });
  return clone;
}

/**
 * The marketplace an item write lands in, and the data root it is under (071,
 * FR-011, FR-023, FR-024).
 *
 * ON A BRANCH the branch scope decides, because it is what the Supervisor
 * couples: a write into any other marketplace's copy in the data clone would
 * be promoted by nothing and discarded with the clone. So the branch must be
 * tied to a marketplace, and the item — when it already exists anywhere, in
 * base or on the branch — must live in THAT one: an id names one item across
 * all the user's marketplaces, which is what lets an existing item's
 * marketplace be derived instead of asked.
 *
 * WITHOUT A BRANCH (an unbranded write) an existing item goes where it lives,
 * and a new one to the only marketplace there is. With several, nobody chose:
 * refused, listing them — never a guess (FR-040).
 */
export async function itemWriteTarget(
  itemId: string,
  branch?: string,
  /** The marketplace the caller means — "New app in <m>". A branch tied to
   *  another one is refused rather than written there. */
  expected?: string,
): Promise<{ dataRoot: string; marketplace: WritableMarketplace }> {
  const dataRoot = await branchDataRoot(branch);
  const home = (await marketplaceOfItem(itemId)) ?? (dataRoot !== dataDir() ? await marketplaceOfItem(itemId, dataRoot) : null);

  if (branch) {
    const scope = await getBranchScope(branch);
    if (scope?.kind !== "marketplace-item") {
      throw new Error(
        `Branch "${branch}" is not tied to a marketplace (${scope ? describeBranchScope(scope) : "no scope recorded"}), ` +
          `so it cannot create or change an item. Start a branch for the app — dev_branch_request with scope "marketplace-item".`,
      );
    }
    if (expected && expected !== scope.marketplaceId) {
      throw new Error(
        `Branch "${branch}" is tied to the ${scope.marketplaceId} marketplace, so "${itemId}" cannot be created in ${expected} on it. ` +
          `Start a branch for ${expected}.`,
      );
    }
    if (home && home.id !== scope.marketplaceId) {
      throw new Error(`"${itemId}" already lives in ${home.label} (${home.id}); branch "${branch}" is tied to ${scope.marketplaceId}. An item id names one item across all your marketplaces.`);
    }
    const target = (await listWritableMarketplaces(dataRoot)).find((m) => m.id === scope.marketplaceId && m.isRepo);
    if (!target) {
      logger().warn(COMPONENT, "branch's marketplace is not present under its data root", { branch, marketplaceId: scope.marketplaceId, dataRoot });
      throw new Error(`Marketplace "${scope.marketplaceId}" is not mounted for branch "${branch}" (${dataRoot}); its content cannot be written there.`);
    }
    return { dataRoot, marketplace: target };
  }

  if (home) {
    if (expected && expected !== home.id) throw new Error(`"${itemId}" already lives in ${home.label} (${home.id}), not ${expected}.`);
    return { dataRoot, marketplace: home };
  }
  const usable = (await listWritableMarketplaces(dataRoot)).filter((m) => m.isRepo);
  if (expected) {
    const mk = usable.find((m) => m.id === expected);
    if (!mk) throw new Error(`"${expected}" is not one of your marketplaces. You have: ${usable.map((m) => m.id).join(", ") || "(none)"}.`);
    return { dataRoot, marketplace: mk };
  }
  if (usable.length === 1) return { dataRoot, marketplace: usable[0] };
  if (usable.length === 0) {
    throw new Error("You have no marketplace to create an app in. Add one in Settings → Repositories (Add repository → Marketplace).");
  }
  throw new Error(`Which marketplace should "${itemId}" go in? You have several (${usable.map((m) => m.id).join(", ")}) and nothing chose one.`);
}
