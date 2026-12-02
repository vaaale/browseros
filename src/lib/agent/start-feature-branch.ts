import "server-only";
import { createFeatureBranch } from "@/lib/system/git";
import { normalizeFeatureBranch, BRANCH_PREFIXES } from "@/lib/agent/feature-branch";
import { supervisorEnabled, supervisorWorkspaceBeginOrThrow } from "@/lib/devharness/supervisor";
import { setBranchScope, normalizeItemId, type BranchScope } from "@/lib/specs/branch-scope";
import { listWritableMarketplaces, marketplaceOfItem, type WritableMarketplace } from "@/lib/marketplace/writable";
import { logger } from "@/lib/logging/server-logger";
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "@/os/path-exists";

// What a new feature branch is FOR, decided and recorded in ONE place (071,
// FR-020).
//
// The rules used to live inline in POST /api/assistant/feature-branches — a
// route doing business logic — which was tolerable while the chat card and
// Build Studio's dialog were its only callers. 071 adds GitLab triage and
// self-heal, which start branches with no HTTP request in sight; four copies
// of "which repositories does this branch touch" is exactly the drift the
// scope file exists to stop.

const COMPONENT = "agent.start-feature-branch";

/** What a caller asks for. `marketplace-item` is the one that can be
 *  ambiguous: everything else names its target. */
export type ScopeRequest =
  | { scope: "bos-core" }
  | { scope: "marketplace-item"; itemId?: string; marketplaceId?: string }
  | { scope: "repository"; repoId: string };

export type ScopeResolution =
  | { ok: true; scope: BranchScope; note?: string }
  /** A NEW item, more than one marketplace, none named. Not an error: the
   *  caller asks the user (the chat card's picker, an issue comment) — or, with
   *  no one to ask, refuses listing these (FR-040). Never a guess. */
  | { ok: false; ambiguous: { marketplaces: WritableMarketplace[] } }
  | { ok: false; error: string };

/** The marketplaces an item can be created in: the repositories. */
async function usableMarketplaces(): Promise<WritableMarketplace[]> {
  return (await listWritableMarketplaces()).filter((m) => m.isRepo);
}

/** Every item id in these marketplaces, sorted. */
async function itemIdsIn(marketplaces: WritableMarketplace[]): Promise<string[]> {
  const ids: string[] = [];
  for (const mk of marketplaces) {
    const entries = await orAbsent(fs.readdir(path.join(mk.root, "items"), { withFileTypes: true }));
    for (const e of entries ?? []) if (e.isDirectory()) ids.push(e.name);
  }
  return ids.sort();
}

/**
 * FR-021/022:
 *  - an EXISTING item goes where it lives; a `marketplaceId` that disagrees is
 *    refused, naming where it lives — obeying it would put a second item with
 *    that id in another repository;
 *  - a NEW item goes to the named marketplace; with none named, to the only
 *    one; with several, the answer is `ambiguous`;
 *  - with none at all, there is nowhere to create anything.
 */
export async function resolveBranchScope(req: ScopeRequest): Promise<ScopeResolution> {
  if (req.scope === "bos-core") return { ok: true, scope: { kind: "bos-core" } };

  if (req.scope === "repository") {
    // REFUSED when it names nothing — the opposite of the item rule below, and
    // deliberately so. An app is created ON the branch, so its id names nothing
    // yet; a project is REGISTERED before work on it can start (050), so an
    // unresolvable id is a typo, and recording it would cut a `prj/*` branch in
    // a repository that does not exist.
    const { listStores } = await import("@/lib/specs/stores");
    const stores = await listStores();
    const target = stores.find((s) => s.id === req.repoId);
    if (!target || target.owner === "item") {
      const known = stores.filter((s) => s.writable && s.owner !== "item" && s.owner !== "system").map((s) => s.id).sort();
      return { ok: false, error: `"${req.repoId}" is not a registered repository. Registered: ${known.join(", ") || "(none)"}.` };
    }
    if (!target.writable) return { ok: false, error: `Repository "${req.repoId}" is read-only and cannot carry a feature branch.` };
    return { ok: true, scope: { kind: "repository", repoId: req.repoId } };
  }

  const itemId = req.itemId ? normalizeItemId(req.itemId) : undefined;
  const wanted = req.marketplaceId?.trim() || undefined;
  if (itemId) {
    const home = await marketplaceOfItem(itemId);
    if (home) {
      if (wanted && wanted !== home.id) {
        return {
          ok: false,
          error: `"${itemId}" lives in ${home.label} (${home.id}), not ${wanted}. A change to it goes where it lives — move it first if it belongs elsewhere.`,
        };
      }
      return { ok: true, scope: { kind: "marketplace-item", itemId, marketplaceId: home.id } };
    }
  }

  const usable = await usableMarketplaces();
  // Reported, not refused: an app is created ON its branch, so a new app's id
  // names nothing until it exists — the scope points at it the moment it does.
  // The items that DO exist are named, so a typo shows.
  const note = itemId ? `"${itemId}" is not an existing item — recorded for the app being created. Your items: ${(await itemIdsIn(usable)).join(", ") || "(none)"}.` : undefined;
  if (wanted) {
    const mk = usable.find((m) => m.id === wanted);
    if (!mk) {
      return { ok: false, error: `"${wanted}" is not one of your marketplaces. You have: ${usable.map((m) => m.id).join(", ") || "(none)"}.` };
    }
    return { ok: true, scope: { kind: "marketplace-item", marketplaceId: mk.id, ...(itemId ? { itemId } : {}) }, ...(note ? { note } : {}) };
  }
  if (usable.length === 0) {
    return {
      ok: false,
      error: "You have no marketplace to create an app in. Add one in Settings → Repositories (Add repository → Marketplace).",
    };
  }
  if (usable.length === 1) {
    return { ok: true, scope: { kind: "marketplace-item", marketplaceId: usable[0].id, ...(itemId ? { itemId } : {}) }, ...(note ? { note } : {}) };
  }
  return { ok: false, ambiguous: { marketplaces: usable } };
}

export type StartedFeatureBranch = { ok: true; branch: string; warning?: string } | { ok: false; error: string; status: number };

/**
 * Create the branch for a scope that has been RESOLVED, and record that scope.
 *
 * THE PREFIX FOLLOWS FROM THE SCOPE, and there is no parameter with which to
 * say otherwise (053 D1): a `repository` scope gets `prj/`, everything else
 * `bos/`.
 */
export async function startFeatureBranch(name: string, scope: BranchScope | undefined): Promise<StartedFeatureBranch> {
  const prefix = scope?.kind === "repository" ? BRANCH_PREFIXES.project : BRANCH_PREFIXES.bos;
  const branch = normalizeFeatureBranch(name, prefix);
  if (!branch) {
    return { ok: false, status: 400, error: `Invalid branch name "${name}": use a lowercase kebab name like "my-change" (1-4 words).` };
  }

  // A project's branch lives only in that project's repository: BOS's own
  // checkout never gets a `prj/*` ref. Under the Supervisor, cutting the
  // branch is ITS job (createFeatureBranch refuses, naming it) — the refusal
  // is the expected answer there, not a failure.
  if (scope?.kind !== "repository") {
    try {
      await createFeatureBranch(branch);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("Supervisor")) return { ok: false, status: 500, error: msg };
    }
  }
  if (scope) await setBranchScope(branch, scope);

  let warning: string | undefined;
  if (scope?.kind === "repository" && supervisorEnabled()) {
    try {
      await supervisorWorkspaceBeginOrThrow(branch, scope.repoId);
    } catch (e) {
      // Recorded but not created is a real, reportable state: work on the
      // branch fails until the Supervisor can provision its worktree.
      warning =
        `The branch "${branch}" was recorded but could not be created in "${scope.repoId}": ${(e as Error).message}. ` +
        `Work on it will fail until the Supervisor can provision its worktree.`;
      logger().error(COMPONENT, "project workspace provisioning failed", undefined, { branch, repoId: scope.repoId, error: (e as Error).message });
    }
  }
  return { ok: true, branch, ...(warning ? { warning } : {}) };
}
