import "server-only";
import path from "path";
import * as specfs from "@/lib/dev/spec-fs";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { canBindTo, itemFolderOf, type MethodDescriptor } from "./types";
import { flavorFor } from "./resolve";
import type { StoreKind } from "@/lib/specs/store-kind";
import type { ProjectRuntimeInstall, RuntimeHomeRef } from "./project-runtime";

// THE way a method is bound to a store or a Project (079). It was the body of
// `/api/specs` `set-method`; it lives here so the route is a thin delegate and
// so binding has one place to install the method's runtime — "install
// automatically on bind" (Alex, 2026-11-21). The manifest write goes through
// spec-fs, so the store's gate (writable, feature branch) applies to the
// binding and to the install alike, on the same branch.

/** Preflight said the change would orphan existing work, and it was not forced. */
export class BindingRefused extends Error {
  constructor(message: string, readonly report: unknown) {
    super(message);
  }
}

export interface BindingResult {
  store: string;
  project?: string;
  from: MethodDescriptor;
  to: MethodDescriptor;
  /** The store's constitution outcome — store scope only. */
  constitution?: string;
  /** Runtimes the bind installed. */
  installed: ProjectRuntimeInstall[];
  /** Homes it could not install into, with why. */
  skipped: { home: RuntimeHomeRef; why: string }[];
}

export async function setMethodBinding(req: {
  storeId: string;
  projectId?: string;
  methodId: string;
  branch?: string;
  force?: boolean;
}): Promise<BindingResult> {
  const { storeId, projectId, methodId, branch } = req;
  const { getMethod } = await import("./registry");
  if (!getMethod(methodId)) throw new Error(`Method "${methodId}" is not installed.`);
  const { getStore } = await import("@/lib/specs/stores");
  const store = (await getStore(storeId)) ?? (branch ? await getStore(storeId, branch) : undefined);
  if (!store) throw new Error(`No spec store "${storeId}".`);
  const { kindOf } = await import("@/lib/specs/store-kind");
  // What the binding MEANS here (090): a method's flavor for this kind of home
  // — `spec-kit` in user-specs is its BOS flavor — through the one rule
  // resolution uses, so the check and the resolution cannot disagree.
  const { resolveBinding } = await import("./resolve");
  const to = resolveBinding(methodId, kindOf(store)).method;
  // Where the method can run at all (083): OpenSpec only in a registered
  // repository, whose `openspec/` its CLI finds.
  assertBindableTo(to, kindOf(store), store.id);
  // A registered repository's store sits where the method it was ADDED with
  // keeps its specs (registerRepository). Rebinding it in place to a method
  // that keeps them elsewhere would leave every unit that method — or its CLI,
  // in its own folder — writes outside the store, undiscovered (085).
  if (kindOf(store) === "arbitrary" && !projectId) {
    const want = to.storeRoot === "." ? "" : path.posix.normalize(to.storeRoot).replace(/\/$/, "");
    if (store.repoOffset !== want) {
      throw new BindingRefused(
        `${to.label} keeps its specs in ${want ? `${want}/` : "the repository root"}, but "${store.id}" keeps them in ${store.repoOffset ? `${store.repoOffset}/` : "the repository root"}. ` +
          `Remove the repository in Settings → Repositories (Forget keeps its files) and add it again with ${to.label} chosen.`,
        undefined,
      );
    }
  }
  // The same for an item (087): its specs are in the folder created with it —
  // `spec/`, or its method's own (OpenSpec's `openspec/`, where its CLI looks).
  const { ITEM_STORE_PREFIX } = await import("@/lib/specs/item-stores");
  const itemStore =
    kindOf(store) === "item" ? store : kindOf(store) === "marketplace" && projectId ? await getStore(`${ITEM_STORE_PREFIX}${projectId}`, branch) : undefined;
  if (itemStore) {
    const have = path.posix.basename(itemStore.repoOffset.replace(/\\/g, "/"));
    const want = itemFolderOf(to);
    if (have !== want) {
      throw new BindingRefused(
        `${to.label} keeps an app's specs in ${want}/, but "${itemStore.label}" keeps them in ${have}/. ` +
          `Create the app with ${to.label} chosen instead (New app in a marketplace).`,
        undefined,
      );
    }
  }
  // Validate the Project BEFORE resolving anything: binding a typo'd id would
  // otherwise write a project.json into a directory that is not a Project,
  // which nothing reads and nothing reports.
  if (projectId) {
    const { getProject } = await import("@/lib/specs/projects");
    if (!(await getProject(storeId, projectId, { branch }))) throw new Error(`Store "${storeId}" has no Project "${projectId}".`);
  }
  // Resolved through THE chain (global default included) so the report names
  // the starting point the store is really at.
  const { methodForStore } = await import("@/lib/specs/pipeline");
  const from = await methodForStore(storeId, projectId);
  const { preflightMethodChange, describePreflight } = await import("./preflight");
  const report = await preflightMethodChange(storeId, from, to, projectId);
  // Preflight is the GATE, not a label beside an already-enabled button.
  if (report.wouldOrphan && req.force !== true) throw new BindingRefused(describePreflight(report), report);

  // Project scope writes the Project's own manifest; store scope the store's.
  // Item stores have no manifest on disk at all — writing one CREATES it,
  // which is why item-stores.ts reads the file rather than requiring it.
  const manifestPath = projectId ? `${storeId}/${projectId}/project.json` : `${storeId}/spec-store.json`;
  const ctx = branch ? { branch } : undefined;
  const raw = (await specfs.exists(manifestPath, ctx)) ? await specfs.readFile(manifestPath, ctx) : "{}";
  // A damaged manifest is an error naming it: read as "{}" (as the route once
  // did, via `.catch(() => "{}")`) the merge below would erase everything in it.
  const current = parseJsonOrUndefined(raw);
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error(`${manifestPath} is not a JSON object; fix it before binding a method.`);
  }
  // MERGE. Rewriting the manifest from known fields would drop whatever a
  // store legitimately carries that this module does not model.
  // ONE key (081 D5): `workflow`, which supersedes `method` (051). Merging
  // `method` into a manifest that binds by `workflow` changed a key the chain
  // never reads.
  const { method: _superseded, ...rest } = current as Record<string, unknown>;
  void _superseded;
  const manifest = { ...rest, workflow: methodId };
  await specfs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", ctx);

  let constitution: string | undefined;
  if (!projectId) {
    const { reconcileConstitution, describeConstitutionOutcome } = await import("./constitution");
    const outcome = await reconcileConstitution(storeId, from, to, { isSystemStore: store.owner === "system", branch, apply: true });
    constitution = describeConstitutionOutcome(outcome, to);
  }
  const installed = await bindingChanged({ store: storeId, ...(projectId ? { project: projectId } : {}) }, branch);
  return { store: storeId, ...(projectId ? { project: projectId } : {}), from, to, ...(constitution ? { constitution } : {}), ...installed };
}

/** After a binding changed — a store's or a Project's manifest, or a Project
 *  created under a bound store — install the governing method's runtime in
 *  every home the change governs that declares one (079 FR-004). Unbinding
 *  removes nothing: `_bmad/` holds the user's committed overrides (rule 3). */
export async function bindingChanged(
  scope: RuntimeHomeRef,
  branch?: string,
): Promise<{ installed: ProjectRuntimeInstall[]; skipped: { home: RuntimeHomeRef; why: string }[] }> {
  const { projectRuntimeStatus, installProjectRuntime } = await import("./project-runtime");
  const out = { installed: [] as ProjectRuntimeInstall[], skipped: [] as { home: RuntimeHomeRef; why: string }[] };
  for (const home of await homesIn(scope, branch)) {
    const st = await projectRuntimeStatus(home, branch);
    if (!st.spec) continue;
    if (st.blocked) {
      out.skipped.push({ home, why: st.blocked });
      continue;
    }
    const r = await installProjectRuntime(home, branch);
    if (r.blocked) out.skipped.push({ home, why: r.blocked });
    else out.installed.push(r);
  }
  return out;
}

/** The homes a binding at `scope` governs: a store's every Project where its
 *  kind keeps one per Project, otherwise the scope itself. */
async function homesIn(scope: RuntimeHomeRef, branch?: string): Promise<RuntimeHomeRef[]> {
  if (scope.project) return [scope];
  const { getStore } = await import("@/lib/specs/stores");
  const store = (await getStore(scope.store)) ?? (branch ? await getStore(scope.store, branch) : undefined);
  if (!store) return [];
  const { kindOf, projectsAre } = await import("@/lib/specs/store-kind");
  if (kindOf(store) === "system") return [];
  if (projectsAre(store) === "none") return [{ store: scope.store }];
  if (kindOf(store) !== "user-specs") return [{ store: scope.store }];
  const { listProjects } = await import("@/lib/specs/projects");
  return (await listProjects(scope.store, { branch })).map((p) => ({ store: scope.store, project: p.id }));
}

const KIND_NAMES: Record<StoreKind, string> = {
  arbitrary: "registered repositories",
  "user-specs": "the user-specs store",
  marketplace: "marketplaces",
  item: "marketplace items",
  system: "the system store",
};

/** Refuses binding `method` to a store of `kind` it cannot run in (083) —
 *  the one gate for every binding path, naming where it can be bound. */
export function assertBindableTo(method: MethodDescriptor, kind: StoreKind, storeId: string): void {
  if (canBindTo(method, kind)) return;
  const allowed = (method.storeKinds ?? []).map((k) => KIND_NAMES[k]).join(" or ");
  throw new BindingRefused(`${method.label} can be bound only to ${allowed}; "${storeId}" is ${KIND_NAMES[kind]}.`, undefined);
}

/** Refuses `method` as the global default (083): the default governs every
 *  store and new item that binds nothing, so a method restricted to some kinds
 *  would reach the others by inheritance, past `assertBindableTo`. */
export function assertDefaultable(method: MethodDescriptor): void {
  if (!method.storeKinds?.length) return;
  // A method whose flavors cover the kinds it does not (090: spec-kit is
  // vanilla in a repository, its BOS flavor elsewhere) is a default for every
  // store. The system store binds nowhere, so it is not asked about.
  const kinds = (Object.keys(KIND_NAMES) as StoreKind[]).filter((k) => k !== "system");
  if (kinds.every((k) => canBindTo(method, k) || flavorFor(method, k))) return;
  const allowed = method.storeKinds.map((k) => KIND_NAMES[k]).join(" or ");
  throw new BindingRefused(
    `${method.label} can be bound only to ${allowed}, so it cannot be the default for every store. Bind it where it runs instead.`,
    undefined,
  );
}
