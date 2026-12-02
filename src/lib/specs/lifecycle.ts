// 049 — project lifecycle, dispatched on store KIND (FR-002a … FR-002c).
//
// ONE implementation. The agent tools and the Build Studio context menus both
// call this, because every divergence in this subsystem so far has come from two
// paths to the same outcome — and the UI is where a divergence is found last.
//
// "A project" is a different OBJECT in each kind of store:
//
//   marketplace store  -> an ITEM        (one repo, many products)
//   user-specs         -> a FOLDER       (037 grouping + feature numbering)
//   arbitrary repo     -> a FOLDER
//   bos-system-specs   -> nothing        (read-only)
//
// "One project" in the taxonomy describes BINDING SCOPE, not this. `user-specs`
// binds one workflow for everything in it AND still contains folders. Collapsing
// those two questions produced two wrong drafts of this feature, in opposite
// directions, so they are kept apart here by construction.

import "server-only";
import { listWritableMarketplaces, type WritableMarketplace } from "@/lib/marketplace/writable";
import { listStores, type SpecStore } from "./stores";
import { ITEM_STORE_PREFIX } from "./item-stores";
import { bindingScopeOf, projectsAre, kindOf } from "./store-kind";
import { createProject, renameProject, deleteProject, listProjects, projectUnitCount } from "./projects";
import * as specfs from "@/lib/dev/spec-fs";
import { stat } from "fs/promises";
import { posix } from "path";

export interface LifecycleCtx {
  /** The active `bos/*` feature branch. Every lifecycle write rides it (FR-013). */
  branch?: string;
}

export interface ProjectRef {
  store: string;
  /** Item id or folder id, depending on the store's kind. */
  id: string;
  label: string;
  path: string;
  /** What this project IS here — so a caller can word its own message. */
  unit: "item" | "folder";
  /** 079: why the governing method's runtime could not be installed into it
   *  (e.g. the store's gate refused). Absent when there was nothing to say. */
  runtimeNotInstalled?: string[];
}

/** One of the user's own marketplaces (071), addressed as a store.
 *
 *  `listStores()` yields `item-<id>` stores, one per item — it has never yielded
 *  a store for the marketplace REPO that holds them, because nothing needed one
 *  until a store had to stand for "where a new app goes". Each marketplace is
 *  one: Build Studio's "New app in <m>" addresses it by its id. */
function marketplaceStore(mk: WritableMarketplace): SpecStore {
  return {
    id: mk.id,
    root: mk.root,
    repoRoot: mk.root,
    repoOffset: "",
    label: mk.label,
    owner: "marketplace",
    writable: true,
    requiresPromote: false,
  };
}

/** Resolve a store id for an OPERATION, marketplace included.
 *
 *  EXPORTED because it was duplicated. `POST /api/specs` re-checked the store
 *  against `listStores()` before dispatching here — and `listStores()` is
 *  exactly what does not yield the marketplace — so the door was shut on the one
 *  op this synthesis exists for: "New app" answered
 *  `Unknown spec store` for the user's marketplace. Build Studio's own comment claimed it
 *  "mirrors the single place lifecycle.ts synthesises the same store
 *  server-side"; there were two places, and only this one knew. */
export async function resolveOpStore(storeId: string, branch?: string): Promise<SpecStore | undefined> {
  const own = (await listWritableMarketplaces()).find((m) => m.id === storeId && m.isRepo);
  if (own) return marketplaceStore(own);
  // Base first, branch only on a miss — an app created ON the branch exists in
  // no base listing, and an op against it (binding its method, above all) would
  // otherwise be refused as an unknown store. Same order, and the same reason,
  // as spec-fs's resolveInStore: the branch lookup costs a Supervisor round
  // trip, so only the case that needs it pays.
  const base = (await listStores()).find((s) => s.id === storeId);
  if (base || !branch) return base;
  return (await listStores(branch)).find((s) => s.id === storeId);
}

async function storeOrThrow(storeId: string): Promise<SpecStore> {
  const store = await resolveOpStore(storeId);
  if (!store) throw new Error(`Unknown spec store "${storeId}".`);
  return store;
}

/** Refuse, with the reason, rather than silently doing something adjacent. */
function assertHasProjects(store: SpecStore): "item" | "folder" {
  const unit = projectsAre(store);
  if (unit === "none") {
    throw new Error(
      kindOf(store) === "system"
        ? `"${store.id}" is BOS's own spec store and is read-only — it has no projects to manage.`
        : `"${store.id}" is itself a single project, so it contains none.`,
    );
  }
  return unit === "items" ? "item" : "folder";
}

/** Create a project: a marketplace ITEM, or a folder in a store-scoped repo.
 *
 *  `workflow` is accepted ONLY where binding scope is per-project (FR-002c).
 *  Silently ignoring it would record an intent the product does not honour;
 *  silently applying it would make one folder disagree with the store it lives
 *  in. Both are worse than refusing and naming where the binding actually
 *  lives. */
export async function createProjectIn(
  storeId: string,
  name: string,
  opts: LifecycleCtx & { workflow?: string } = {},
): Promise<ProjectRef> {
  const store = await storeOrThrow(storeId);
  if (!store.writable) throw new Error(`Store "${storeId}" is read-only.`);
  const unit = assertHasProjects(store);

  if (opts.workflow && bindingScopeOf(store) !== "project") {
    throw new Error(
      `"${storeId}" binds ONE workflow for everything in it, so a per-project workflow cannot apply here. ` +
        `Set the store's own method instead, then create the project.`,
    );
  }

  if (unit === "item") {
    // A marketplace store's projects ARE its items, so this is item creation —
    // the same mechanism app_spec_create uses, not a parallel one.
    const { createItemSpec } = await import("./create");
    // Binding is createItemSpec's own, so this path and the agent's
    // (app_spec_create) cannot differ. It used to be done here afterwards,
    // which meant only the caller that remembered got a bound item.
    // THIS marketplace: the heading the user chose. A branch tied to another
    // one is refused, never silently written there (071).
    // No body: the app's name becomes its spec's title — or, under a method
    // whose work is in sections, there is no single spec to title (087).
    const { id, path } = await createItemSpec({
      name,
      branch: opts.branch,
      marketplaceId: storeId,
      ...(opts.workflow ? { workflow: opts.workflow } : {}),
    });
    // 079: a new item under a method with a runtime gets it, as on any bind.
    const notInstalled = await installOnCreate({ store: `${ITEM_STORE_PREFIX}${id}` }, opts.branch);
    return { store: storeId, id, label: name.trim(), path, unit, ...notInstalled };
  }

  const project = await createProject(storeId, name, undefined, opts);
  // 079: a Project created under a store bound to a method with a runtime
  // gets its own, in the same branch as the Project itself.
  const notInstalled = await installOnCreate({ store: storeId, project: project.id }, opts.branch);
  return { store: storeId, id: project.id, label: project.label, path: project.path, unit, ...notInstalled };
}

export async function renameProjectIn(
  storeId: string,
  projectId: string,
  newName: string,
  ctx: LifecycleCtx = {},
): Promise<ProjectRef> {
  const store = await storeOrThrow(storeId);
  if (!store.writable) throw new Error(`Store "${storeId}" is read-only.`);
  const unit = assertHasProjects(store);
  if (unit === "item") {
    throw new Error(
      `Renaming a marketplace item is not a spec operation — its id is its install identity ` +
        `(data/system/<id>) and is referenced by the marketplace manifest. Not supported here.`,
    );
  }
  const p = await renameProject(storeId, projectId, newName, ctx);
  return { store: storeId, id: p.id, label: p.label, path: p.path, unit };
}

/** What a delete confirmation must quote (FR-006).
 *
 *  "Delete the empty folder I just made" and "delete 30 specs" are the same
 *  click without a count. */
export async function describeProjectDeletion(
  storeId: string,
  projectId: string,
  ctx: LifecycleCtx = {},
): Promise<{ label: string; units: number; unit: "item" | "folder" }> {
  const store = await storeOrThrow(storeId);
  const unit = assertHasProjects(store);
  // On the branch the delete will run on: the Project may exist only there.
  const project = (await listProjects(storeId, ctx)).find((p) => p.id === projectId);
  if (!project && unit === "folder") throw new Error(`Store "${storeId}" has no project "${projectId}".`);

  const { methodForStore } = await import("./pipeline");
  const descriptor = await methodForStore(storeId);
  // NOT `.catch(() => 0)`. This number IS the confirmation: a count that failed
  // and reported 0 tells the user "this removes 0 units", and they confirm
  // deleting thirty specs believing the folder is empty. A swallowed error that
  // yields a PLAUSIBLE value is worse than one that yields a crash.
  const units = await projectUnitCount(storeId, projectId, descriptor, ctx);
  return { label: project?.label ?? projectId, units, unit };
}

export async function deleteProjectIn(storeId: string, projectId: string, ctx: LifecycleCtx = {}): Promise<void> {
  const store = await storeOrThrow(storeId);
  if (!store.writable) throw new Error(`Store "${storeId}" is read-only.`);
  const unit = assertHasProjects(store);
  if (unit === "item") {
    throw new Error(
      `Deleting a marketplace item is an uninstall plus a repository change, not a spec operation. ` +
        `Not supported here.`,
    );
  }
  await deleteProject(storeId, projectId, ctx);
}

// ── 052 — FOLDER deletion (D2) ───────────────────────────────────────────────
//
// A Project is not the only deletable container. The tree draws plain `dir` and
// `feature` folders too, and neither could be removed at all: the only
// destructive ops here were project-addressed, and the bare
// `DELETE /api/specs?path=` files use has no count and no unconfirmed guard
// (ADR-2). So folder delete is a SECOND op pair on the SAME code path, with the
// same confirm-and-count discipline — not a third way to destroy a directory.
//
// Addressed by store-prefixed PATH, not by id (ADR-3): a plain `dir` is not a
// project and has no id; the path is the only thing the tree holds.

/** What a folder deletion would remove — the number the confirmation quotes. */
export interface DirDeletion {
  /** The folder's own name, which is what the user right-clicked. */
  label: string;
  /** Store-prefixed path, echoed back so a stale dialog cannot confirm a
   *  different folder than the one it described. */
  path: string;
  /** Feature units (directories that are a leaf under the store's method). */
  units: number;
  /** Files below it, at any depth — the half that makes "0 units" honest for a
   *  folder holding loose notes. */
  files: number;
}

/** Resolve a store-prefixed folder path for an operation: the store (through
 *  the SAME synthesis every other op uses) plus the store-relative part.
 *
 *  NORMALISED first, then required to name something below the store root.
 *  Both halves matter for a recursive delete: `"user-specs/."` has a non-empty
 *  relative part and resolves to the store ROOT, and `prepareStoreWrite`'s (branch-route.ts) "writes
 *  must target a file inside a Project" — the only thing that catches it today
 *  — does not apply to item-owned stores at all, so one mis-sent path would
 *  take an item's whole spec facet with it. */
async function resolveFolderOp(fullPath: string, branch?: string): Promise<{ store: SpecStore; rel: string }> {
  const norm = posix
    .normalize((fullPath ?? "").replace(/\\/g, "/"))
    .replace(/^\/+|\/+$/g, "");
  const [storeId, ...rest] = norm.split("/");
  const rel = rest.join("/");
  // After normalising, a surviving "." or ".." can only be an attempt to climb
  // out — `resolveInStore` would catch the escape, but a destructive op says so
  // itself rather than relying on the layer below to notice.
  const walksOut = rel.split("/").some((seg) => seg === "." || seg === "..");
  if (!storeId || !rel || walksOut) {
    throw new Error(`"${fullPath || "(empty)"}" is not a folder inside a store — expected "<store>/<folder>".`);
  }
  const store = await resolveOpStore(storeId, branch);
  if (!store) throw new Error(`Unknown spec store "${storeId}".`);
  return { store, rel };
}

/** What a folder delete would remove (FR-006).
 *
 *  The walk goes through `specfs`, so it honours the same branch/worktree
 *  routing the delete itself will use — counting base while deleting the
 *  branch's copy would quote a number about a different directory. */
export async function describeDirDeletion(fullPath: string, ctx: LifecycleCtx = {}): Promise<DirDeletion> {
  const { store, rel } = await resolveFolderOp(fullPath, ctx.branch);
  // NOT `exists()`. This number gates a destructive confirmation, so the
  // difference between "empty" and "unreadable" has to reach the caller: a
  // count that failed and reported 0 tells the user "this removes nothing" and
  // they confirm deleting thirty specs. `stat` throws with the real errno.
  const st = await stat(await specfs.resolveAbsolutePath(`${store.id}/${rel}`, ctx));
  if (!st.isDirectory()) {
    throw new Error(`"${fullPath}" is a file, not a folder — delete it as a file.`);
  }

  const { methodForStore } = await import("./pipeline");
  const descriptor = await methodForStore(store.id);
  const { isLeafListing } = await import("./leaf");
  // `insideUnit` keeps the unit count comparable to projectUnitCount's: a
  // feature's own sub-folders (contracts/, research/) are part of that one
  // unit, not units of their own. Files keep counting all the way down.
  const walk = async (at: string, insideUnit: boolean): Promise<{ units: number; files: number }> => {
    const entries = await specfs.listDir(`${store.id}/${at}`, ctx);
    const isLeaf = !insideUnit && isLeafListing(entries, descriptor, at);
    let units = isLeaf ? 1 : 0;
    let files = entries.filter((e) => e.type === "file").length;
    for (const e of entries) {
      if (e.type !== "dir") continue;
      const sub = await walk(`${at}/${e.name}`, insideUnit || isLeaf);
      units += sub.units;
      files += sub.files;
    }
    return { units, files };
  };

  const { units, files } = await walk(rel, false);
  return { label: rel.split("/").pop() ?? rel, path: `${store.id}/${rel}`, units, files };
}

/** Delete a folder and everything in it, on the active feature branch (FR-007).
 *
 *  Like `deleteProject`, it takes no confirm flag: a boolean passed through an
 *  API is a parameter, not a confirmation. The unconfirmed-request guard lives
 *  at the route, where the request arrives (FR-008).
 *
 *  The frozen-section gate is spec-fs's own (081 D2): every write, by every
 *  caller, passes it — a gate applied per caller had been re-forgotten twice. */
export async function deleteDirIn(fullPath: string, ctx: LifecycleCtx = {}): Promise<void> {
  const { store, rel } = await resolveFolderOp(fullPath, ctx.branch);
  if (!store.writable) throw new Error(`Store "${store.id}" is read-only.`);
  // Already recursive (fs.rm { recursive: true }) and already commits on save,
  // behind the same branch/writability gate as any write — one implementation,
  // not a second removal path.
  await specfs.remove(`${store.id}/${rel}`, ctx);
}

/** The bind hook for something just created (079 FR-004). A home it could
 *  not install into is returned with why, for the caller to show — the
 *  creation itself succeeded and is not undone. */
async function installOnCreate(home: { store: string; project?: string }, branch?: string): Promise<{ runtimeNotInstalled?: string[] }> {
  const { bindingChanged } = await import("./method/binding");
  const { skipped } = await bindingChanged(home, branch);
  return skipped.length ? { runtimeNotInstalled: skipped.map((s) => s.why) } : {};
}
