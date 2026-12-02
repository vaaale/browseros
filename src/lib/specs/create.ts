import "server-only";
import type { ItemFiles } from "@/lib/apps/item-files";
import path from "path";
import { installItem } from "@/lib/apps/store";
import { isSafeItemId } from "@/os/item-id";
import { getInstalledItem, isItemInstalled, RESERVED_ITEM_IDS, type InstalledItem } from "@/system/items/installed";
import { ITEM_STORE_PREFIX } from "./item-stores";
import { pathExists } from "@/os/path-exists";
import { itemSpecFolder } from "@/system/items/spec-folder";
import { STORE_MANIFEST } from "./stores";
import { isOneSpecPerItem, itemFolderOf, type MethodDescriptor } from "./method/types";

// Marketplace-item specs are decided up front (overriding 018/specify's original
// "always centralize in user-specs, classify late via an App Target field"
// convention — a deliberate product decision, not an oversight) and land INSIDE
// the item itself, via the SAME installItem() chokepoint app/service code goes
// through (035) — never a second, parallel write path into a marketplace.

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `item-${Date.now().toString(36)}`;
}

async function uniqueItemId(base: string): Promise<string> {
  let id = base;
  for (let n = 2; await isItemInstalled(id); n++) id = `${base}-${n}`;
  return id;
}

/** The method a new item is created under: the named workflow's, else the
 *  default. 049 FR-002: an explicitly named workflow wins, so "create a
 *  document processing app using the bmad-enterprise workflow" gets THAT
 *  method's artifact name and folder rather than the default's. */
async function creationMethod(workflow?: string): Promise<MethodDescriptor> {
  if (workflow) {
    const { resolveBinding } = await import("./method/resolve");
    return resolveBinding(workflow, "item").method;
  }
  // Nothing exists yet to resolve against, so this is the DEFAULT question,
  // asked by name rather than by assembling a partial binding — which is how
  // this line came to pass an EMPTY one and make Settings' default inert.
  const { defaultMethod } = await import("./pipeline");
  return defaultMethod();
}

/** 045 FR-015: the primary artifact is whatever the method calls it, not the
 *  literal "spec.md". An item store created under a framework whose leaf
 *  marker is `proposal.md` would otherwise be written with a spec.md nothing
 *  then discovers. */
async function primaryArtifactName(method: MethodDescriptor): Promise<string> {
  const { leafMarkerFor } = await import("./leaf");
  return leafMarkerFor(method);
}

async function itemHasSpec(item: InstalledItem): Promise<boolean> {
  // A question about THIS item's own specs, wherever it keeps them (087) — not
  // about a workflow being requested for some other item. Its folder holding a
  // binding, or the default's primary artifact, is a spec already there.
  const folder = await itemSpecFolder(item.itemPath);
  if (await pathExists(path.join(item.itemPath, folder, STORE_MANIFEST))) return true;
  return pathExists(path.join(item.itemPath, folder, await primaryArtifactName(await creationMethod())));
}

// installItem()'s own id-collision handling is check-then-act with no lock —
// two concurrent createItemSpec calls for the same name/id could both pass
// the "not installed yet"/"no spec yet" checks below before either actually
// writes, silently clobbering one another. Serialize on the CANDIDATE id (the
// explicit id, or the base slug two same-named auto-id calls would both
// compute) so the second call always observes the first's result. Chains onto
// the previous call for the same key regardless of its outcome (`.then(fn,
// fn)`), so a rejected call never wedges the queue for that key.
const creationLocks = new Map<string, Promise<unknown>>();
function withCreationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = creationLocks.get(key) ?? Promise.resolve();
  const result = prior.then(fn, fn);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  creationLocks.set(key, settled);
  // Bound growth: once this chain settles, drop the entry — UNLESS a newer
  // call already queued behind it and replaced the map entry, in which case
  // that newer entry must be left alone. Without this, every distinct
  // name/id ever passed to createItemSpec would leave a permanent Map entry
  // for the life of the process.
  void settled.then(() => {
    if (creationLocks.get(key) === settled) creationLocks.delete(key);
  });
  return result;
}

/** A new app's spec files laid out as its first feature (092). A folder that
 *  is one spec (its primary artifact at the root: a body, or an adopted
 *  one-spec app) moves into `001-<id>/`; one that is already a project (an
 *  adopted app of features) is kept as it is. The binding stays at the root. */
function firstFeatureFiles(id: string, primary: string, files: ItemFiles): ItemFiles {
  if (!(primary in files)) return files;
  return Object.fromEntries(Object.entries(files).map(([rel, content]) => [rel === STORE_MANIFEST ? rel : `001-${id}/${rel}`, content]));
}

/** The next feature of an existing app that is a project (092) — numbered past
 *  every numbered folder, as gitlab_start_feature numbers a Project's, so a
 *  feature being written concurrently (a folder, no spec yet) is not reused.
 *  Written through spec-fs, so the store's gate decides. Undefined when the app
 *  is not a project (it is one spec, or its method keeps work in sections). */
async function nextFeatureOfApp(id: string, name: string, input: CreateItemSpecInput): Promise<{ id: string; path: string; created: "feature" } | undefined> {
  const storeId = `${ITEM_STORE_PREFIX}${id}`;
  const ctx = { branch: input.branch };
  const { methodForStore, itemShape } = await import("./pipeline");
  const method = await methodForStore(storeId, undefined, input.branch);
  if ((await itemShape(storeId, method, ctx)) !== "features") return undefined;
  if (input.specFiles) throw new Error(`An adopted spec becomes a new app; "${id}" exists — adopt it under another name.`);
  const specfs = await import("@/lib/dev/spec-fs");
  let max = 0;
  for (const e of await specfs.listDir(storeId, ctx)) {
    const m = e.type === "dir" ? e.name.match(/^(\d+)-/) : null;
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const featureId = `${String(max + 1).padStart(3, "0")}-${slugify(name)}`;
  const file = `${storeId}/${featureId}/${await primaryArtifactName(method)}`;
  await specfs.writeFile(file, input.specBody ?? `# ${name}\n`, ctx);
  return { id, path: file, created: "feature" };
}

export interface CreateItemSpecInput {
  name: string;
  /** Explicit item id (new or existing). Omit to derive a fresh, collision-free id from `name`. */
  id?: string;
  /** The primary artifact's content — a fresh spec. At most one of `specBody`
   *  and `specFiles` is given; neither: the app's name as its title (or, under
   *  a method whose work is in sections, no spec at all — 087). */
  specBody?: string;
  /** A whole existing spec folder, keyed by path relative to `spec/` — an
   *  ADOPTED spec (028), forked in as-is. It must contain the method's primary
   *  artifact, or the new item would hold a spec nothing discovers. */
  specFiles?: ItemFiles;
  /** 049 FR-002: the workflow this item's specs are authored under. Decides the
   *  PRIMARY ARTIFACT'S NAME, so it must be known at creation — binding
   *  afterwards orphans the first artifact, which was written under the old
   *  method's leaf marker and is not discovered by the new one. */
  workflow?: string;
  /** The active `bos/*` feature branch. REQUIRED: creating an item's spec is a
   *  write to one of the user's marketplaces, and every write to a writable spec store is
   *  branch-gated (branch-route.ts's prepareStoreWrite). Without this, app_spec_create
   *  was the one hole left in that rule — it reaches the marketplace through
   *  installItem() rather than through spec-fs, so spec-fs's own gate never
   *  saw it and a brand-new item's spec went live with no branch at all. */
  branch?: string;
  /** The marketplace the caller means (071) — Build Studio's "New app in <m>".
   *  Refused when the branch writes into another one. */
  marketplaceId?: string;
}

/** Create (or add a spec to) a marketplace item, via installItem() — the item is
 *  real, symlinked, and git-committed the moment its spec exists, even before any
 *  app/service/plugin code does. Refuses (before writing anything) if the id is
 *  reserved, already belongs to a marketplace-sourced item, or already has a spec
 *  — the last case points the caller at the edit tools instead, mirroring the
 *  existing spec_write-vs-spec_edit distinction. The reserved-id and
 *  marketplace-origin checks are ALSO enforced inside installItem() itself now
 *  (the actual root fix, protecting app_install/app_build too) — repeating them
 *  here is deliberate, not drift: it gives a clearer, spec-creation-specific
 *  error before even attempting the write, and (unlike installItem()'s own
 *  check) runs inside the lock below, so it's also race-free against a second
 *  concurrent createItemSpec call for the same id.
 *
 *  Branch-gated exactly like every other spec write: refused outright without
 *  an active feature branch (unconditionally — NOT contingent on a Supervisor
 *  being present, mirroring prepareStoreWrite), and installed as a draft so that
 *  under the Supervisor it lands on that branch's coupled marketplace worktree
 *  rather than on the live checkout. */
export async function createItemSpec(input: CreateItemSpecInput): Promise<{ id: string; path: string; created: "app" | "feature" }> {
  const name = input.name.trim();
  if (!name) throw new Error("A name is required.");
  if (input.specBody !== undefined && input.specFiles !== undefined) {
    throw new Error("Give at most one of specBody (a new spec) or specFiles (an existing spec folder).");
  }
  if (!input.branch) {
    throw new Error(
      "Creating an item's spec needs an active feature branch. Call dev_branch_request (task = a one-line description of this work), " +
        "wait for the user to confirm the branch name, then retry this exact call. Do not look for another tool.",
    );
  }
  const branch = input.branch;
  const method = await creationMethod(input.workflow);
  // What to record: a bare method id stays bare, so the app keeps resolving to
  // its flavor by where it is (090); a workflow stays qualified.
  const qualified = input.workflow ? (await import("./method/resolve")).resolveBinding(input.workflow, "item").binding : undefined;
  if (input.workflow) {
    // Before anything is written (083): a method that cannot run in an item
    // would leave one created, named for a method nothing can bind to it.
    const { assertBindableTo } = await import("./method/binding");
    assertBindableTo(method, "item", input.id?.trim() || name);
  }
  // 087: a method whose work is in named sections (OpenSpec's changes and
  // specs) has no single spec to write — the item's work starts with the
  // method's own workflows. A whole spec folder (adoption) is copied in.
  const oneSpec = isOneSpecPerItem(method);
  // 092: under a method whose apps are projects, a new app's spec is its FIRST
  // FEATURE, `<folder>/001-<id>/`, upstream's layout.
  const features = oneSpec && method.itemUnits === "features";
  if (!oneSpec && input.specBody !== undefined) {
    throw new Error(
      `${method.label} keeps an app's work in its sections (${method.sections.map((x) => x.rel).join(", ")}), not in one spec: ` +
        `create the app without a spec body, then start its work with ${method.label}'s own workflows.`,
    );
  }
  const folder = itemFolderOf(method);
  const explicitId = input.id?.trim();
  if (explicitId !== undefined) {
    if (!explicitId) throw new Error("id must not be empty.");
    if (!isSafeItemId(explicitId)) {
      throw new Error(`Invalid item id "${explicitId}": must contain only letters, digits, '.', '_', '-', and not be "." or "..".`);
    }
  }
  const lockKey = explicitId ?? slugify(name);

  return withCreationLock(lockKey, async () => {
    const id = explicitId ?? (await uniqueItemId(lockKey));
    if (RESERVED_ITEM_IDS.has(id)) {
      throw new Error(`"${id}" is a reserved item id and cannot be used.`);
    }
    const existing = await getInstalledItem(id);
    if (existing && existing.origin !== "local") {
      throw new Error(`Item "${id}" is already installed from a marketplace, not your own — pick a different id.`);
    }
    if (existing && (await itemHasSpec(existing))) {
      // An app that is a project gets its next feature (092); one that IS its
      // spec is edited, not added to.
      const next = await nextFeatureOfApp(id, name, input);
      if (next) return next;
      throw new Error(`Item "${id}" already has a spec — use app_spec_write/app_spec_edit/app_spec_patch to modify it.`);
    }
    const primary = await primaryArtifactName(method);
    // One spec: the given body, or the app's name as its title. In an app of
    // features, that spec is its first feature (092).
    const given = input.specFiles ? { ...input.specFiles } : undefined;
    const specFiles: ItemFiles = features
      ? firstFeatureFiles(id, primary, given ?? { [primary]: input.specBody ?? `# ${name}\n` })
      : { ...(given ?? (oneSpec ? { [primary]: input.specBody ?? `# ${name}\n` } : {})) };
    const primaryAt = features ? Object.keys(specFiles).filter((k) => k.endsWith(`/${primary}`)).sort()[0] : primary in specFiles ? primary : undefined;
    if (oneSpec && !primaryAt) {
      throw new Error(
        `The spec has no ${primary} — the primary artifact its method looks for — so it would be invisible once created.`,
      );
    }
    // A folder other than the default is found by its manifest (087), so one is
    // written there with the specs — before anything reads it. It binds only
    // what was named: an app created with no method follows the user's default,
    // as one in `spec/` always has (092 — the default's folder is `specs/` now).
    if (folder !== "spec") {
      specFiles[STORE_MANIFEST] = JSON.stringify(qualified ? { workflow: qualified } : {}, null, 2) + "\n";
    }
    const files = Object.fromEntries(Object.entries(specFiles).map(([rel, content]) => [`${folder}/${rel}`, content]));
    await installItem({ name, id, files }, { draft: true, branch: input.branch, ...(input.marketplaceId ? { marketplaceId: input.marketplaceId } : {}) });
    // BIND AT BIRTH, here rather than in each caller. The workflow already
    // decided this file's NAME; recording it is the other half of the same
    // fact, and leaving it to the caller is why an app created by the AGENT
    // ("build an app using the BMAD method") came out reporting the global
    // default — Build Studio's dialog bound afterwards, app_spec_create did
    // not, and nothing said so. One creation path, one binding.
    if (qualified) {
      const { setItemWorkflow } = await import("./item-binding");
      await setItemWorkflow(id, qualified, input.branch);
    }
    // The branch now knows which item it is for. It usually could not know
    // before: the branch is created first, so a new app's id does not exist yet
    // to be passed to dev_branch_request — and an unattributed marketplace
    // branch is one no row in the tree can badge.
    const { attributeBranchToItem } = await import("./branch-scope");
    await attributeBranchToItem(branch, id);
    return { id, path: oneSpec ? `${ITEM_STORE_PREFIX}${id}/${primaryAt}` : `${ITEM_STORE_PREFIX}${id}`, created: "app" };
  });
}
