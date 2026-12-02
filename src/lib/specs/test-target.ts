import path from "node:path";
import type { SpecStore } from "./stores";
import { isProjectStore } from "./stores";
import { ITEM_STORE_PREFIX } from "./item-stores";

// WHERE a unit's e2e tests live and how to run them, as one decision.
//
// Two store kinds answer this differently and the difference is load-bearing:
//
//  • a repo-rooted store (system/user/marketplace specs) keeps its tests in
//    BOS's own checkout, run from BOS's cwd under BOS's playwright.config.ts;
//  • an ITEM's content lives inside the item, so its tests must run from the
//    item with the item's OWN config — running them from BOS's cwd would
//    execute BOS's suite and report that as the item's result (046 FR-014).
//
// Before this, the second case was simply refused, which left an agent that
// genuinely needed to run an item's e2e with no supported path at all. What it
// did instead is the reason this module exists: it wrote a Playwright config
// into BOS's live checkout (`okf-item-pw.config.ts`), pointed `testDir` at the
// item, and ran it by hand — and that untracked file blocked the next promote.
// `playwright.wfitem.config.ts`, tracked in the repo root, is the same
// improvisation from an earlier occasion.
//
// AGENTS.md §3 already names the destination ("A marketplace item's e2e belongs
// in that item's own repo, under items/<id>/e2e/ with its own
// playwright.config.ts"). This makes that layout runnable, so nothing has to be
// written into BOS to test an item.
//
// Pure: paths only, no fs. The caller checks existence and reports what is
// missing — an absent item config is an actionable instruction to the item's
// author, not a failure mode to paper over by generating one.

export type TestTarget =
  | { kind: "repo"; specFileRel: string }
  | { kind: "item"; itemDir: string; configPath: string; specRel: string }
  | { kind: "unsupported"; error: string };

/** The item's own Playwright config, by convention, beside its `e2e/`. */
export const ITEM_PLAYWRIGHT_CONFIG = "playwright.config.ts";

/**
 * @param storeRoot WHERE this store's content is **for this operation** —
 *   `store.root` for a plain run, the branch-coupled worktree when the run is
 *   scoped to a feature branch. Explicit rather than read off `store.root`,
 *   because reading it off the store is precisely how an item's tests came to
 *   run from base's copy while its specs were being written to the branch.
 */
export function resolveTestTarget(
  store: SpecStore,
  featureId: string | undefined,
  template: string,
  storeRoot: string,
): TestTarget {
  if (store.owner === "item") {
    // An item's spec is FLAT (`item-<id>/spec.md`), so there is no trailing
    // feature segment to take a unit id from — the id is the item's own.
    const itemId = store.id.startsWith(ITEM_STORE_PREFIX) ? store.id.slice(ITEM_STORE_PREFIX.length) : store.id;
    // The store root is the item's spec folder (`spec/`, or its method's own, 087); the item is its parent.
    const itemDir = path.dirname(storeRoot);
    return {
      kind: "item",
      itemDir,
      configPath: path.join(itemDir, ITEM_PLAYWRIGHT_CONFIG),
      specRel: template.replace("<unit-id>", itemId),
    };
  }

  // A registered project (053) is not a store BOS failed to locate — it is one
  // BOS deliberately does not run. There is no preview, no port and no build
  // for a project, so there is no BrowserOS-side way to run anything and no
  // green light to give: "a claim that a project works must come from the
  // project's own commands, run by the agent" (AGENTS.md §4). Say that, rather
  // than the generic "no way to locate its tests", which sends an agent looking
  // for a path to supply.
  if (isProjectStore(store)) {
    return {
      kind: "unsupported",
      error:
        `"${store.id}" is a registered PROJECT — BrowserOS drives it but does not host it, so it has no preview to ` +
        `test against and BOS runs none of its tests. Run them with the project's own commands via run_command, ` +
        `inside its workspace, and record the result in its spec yourself.`,
    };
  }

  if (store.testRoot === "repo") {
    if (!featureId) {
      return { kind: "unsupported", error: `Store "${store.id}" needs a feature folder to locate its test file; "${store.id}" alone does not name one.` };
    }
    return { kind: "repo", specFileRel: template.replace("<unit-id>", featureId) };
  }

  return {
    kind: "unsupported",
    error:
      `Store "${store.id}" (owner: ${store.owner}) has no test root and is not an item, ` +
      `so BOS has no way to locate its tests. Running them from BOS's own checkout would execute BOS's suite ` +
      `and report that as this unit's result.`,
  };
}
