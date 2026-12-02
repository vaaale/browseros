// 048 T021 / FR-026 — what a pack installs into the user's own repository.
//
// BMAD does not work without it: 75 of its skill files shell out to
// `{project-root}/_bmad/scripts/*.py`, and `_bmad/custom/<skill>.toml` is where a
// team's committed customisations live. Neither can live in BOS's `data/` —
// `{project-root}` is where `npx bmad-method install` puts them, so BMAD's own
// CLI keeps working on the same checkout, and an override is committed with the
// code it describes.
//
// THIS MODULE WRITES INTO SOMEONE ELSE'S REPOSITORY. Three rules follow, and
// they are the whole reason it is a module rather than four lines somewhere:
//
//   1. ONLY WHEN DECLARED. A pack asks for it by name (`projectRuntime`) or BOS
//      touches no repository on its behalf. There is no inference and no
//      convention — a pack that needs nothing gets nothing.
//   2. ON BIND, THROUGH THE STORE'S GATE (079; Alex replaced "never as a side
//      effect" on 2026-11-21). Binding a method that declares a runtime
//      installs it (`bindingChanged`, binding.ts), as BMAD's own installer
//      would: the runtime belongs to the project and is committed with it.
//      Every install passes the store's write gate (`assertStoreWritable`,
//      spec-fs) — a writable store and a feature branch — and lands on that
//      branch's copy, like every other spec write. Opening a store, listing
//      specs or resolving a method still installs nothing.
//   3. NEVER OVER THE USER'S OWN FILES. `preserve` paths are written once and
//      then left alone forever, because they hold committed team customisations
//      and an upgrade that reverts them is the silent-loss failure this whole
//      feature series exists to stop.
//
// WHERE: `{project-root}` is where the work's code lives (`runtimeHome`): a
// `user-specs` Project folder (one runtime per BOS Project — Alex), a
// registered repository's root, an item's folder. Never the system store.

import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { logger } from "@/lib/logging/server-logger";
import { listStores } from "@/lib/specs/stores";
import { methodForStore } from "@/lib/specs/pipeline";
import { methodPackRoot } from "./registry";
import { declaredPath } from "./pack-path";
import type { MethodDescriptor, ProjectRuntimeSpec } from "./types";

const COMPONENT = "specs.method.project-runtime";

/** Where a method's runtime may live: a store, and — where the store's kind
 *  keeps one per Project — the Project. */
export interface RuntimeHomeRef {
  store: string;
  project?: string;
}

export interface RuntimeHome extends RuntimeHomeRef {
  /** `{project-root}`, absolute, on the branch asked about. */
  path: string;
  /** Whether the store's write gate passes on that branch. */
  writable: boolean;
  /** The gate's reason when it does not. */
  why?: string;
}

/** The store's kind keeps no runtime here, or the home does not exist. */
export class NoRuntimeHomeError extends Error {}

/** THE answer to "where is `{project-root}`" (079 FR-001), by the store's
 *  KIND — which already says what a Project is there (store-kind.ts). */
export async function runtimeHome(ref: RuntimeHomeRef, branch?: string): Promise<RuntimeHome> {
  const { storeWriteRootOn } = await import("@/lib/dev/spec-fs");
  const { kindOf } = await import("@/lib/specs/store-kind");
  const ctx = branch ? { branch } : undefined;
  // Where an install WRITES — the branch's copy, through the store's gate and
  // route — or, when the gate refuses, where the store is as the branch sees
  // it, with why. Never the READ route: that answers base for a store the
  // branch has not touched, and an install writes with `fs`.
  const { store, root, refusal } = await storeWriteRootOn(ref.store, ctx);
  let home: string;
  switch (kindOf(store)) {
    case "system":
      throw new NoRuntimeHomeError(`"${store.id}" is read-only: no method runtime is installed there.`);
    case "marketplace": {
      // Its Projects are its items, each its own `item-<id>` store.
      if (!ref.project) throw new NoRuntimeHomeError(`"${store.id}" keeps one runtime per item — choose an item.`);
      const { ITEM_STORE_PREFIX } = await import("@/lib/specs/item-stores");
      const item = await runtimeHome({ store: `${ITEM_STORE_PREFIX}${ref.project}` }, branch);
      return { ...item, store: ref.store, project: ref.project };
    }
    case "item":
    case "arbitrary": {
      // Where the code is: the repository's root for a registered repository
      // (where BMAD's CLI installs), `items/<id>/` beside an item's spec. Both
      // are a path WITHIN the store's repository, taken from the repository —
      // `repoRoot` off-branch, the branch's mount on one — and never by
      // climbing from `root`, which for a store reached by symlink is the link
      // (store.ts's `repoOffset` note: that walk lands in the data dir).
      const within = kindOf(store) === "item" ? path.posix.dirname(store.repoOffset) : "";
      const repo = root === store.root ? store.repoRoot : climb(root, store.repoOffset);
      home = path.join(repo, within === "." ? "" : within);
      break;
    }
    case "user-specs": {
      if (!ref.project) throw new NoRuntimeHomeError(`"${store.id}" keeps one runtime per Project — choose a Project.`);
      const { getProject } = await import("@/lib/specs/projects");
      if (!(await getProject(store.id, ref.project, ctx))) throw new NoRuntimeHomeError(`"${store.id}" has no Project "${ref.project}".`);
      home = path.join(root, ref.project);
      break;
    }
  }
  return { store: ref.store, ...(ref.project ? { project: ref.project } : {}), path: home, writable: !refusal, ...(refusal ? { why: refusal.message } : {}) };
}

/** `root` is a branch mount joined with `offset` (spec-fs `resolveInStore`):
 *  undo that join to get the mount — the repository on the branch. */
function climb(root: string, offset: string): string {
  const parts = offset.split("/").filter(Boolean);
  return parts.length ? path.resolve(root, ...parts.map(() => "..")) : root;
}

/** The method governing a home — for a marketplace item, its own `item-<id>`
 *  store's binding. */
async function methodOfHome(ref: RuntimeHomeRef, branch?: string): Promise<MethodDescriptor> {
  const { storeRootOn } = await import("@/lib/dev/spec-fs");
  const { kindOf } = await import("@/lib/specs/store-kind");
  const { store } = await storeRootOn(ref.store, branch ? { branch } : undefined);
  if (kindOf(store) === "marketplace" && ref.project) {
    const { ITEM_STORE_PREFIX } = await import("@/lib/specs/item-stores");
    return methodForStore(`${ITEM_STORE_PREFIX}${ref.project}`, undefined, branch);
  }
  return methodForStore(ref.store, ref.project, branch);
}

export interface ProjectRuntimeStatus extends RuntimeHomeRef {
  storeId: string;
  /** The method that asked for it. */
  methodId: string;
  /** `{project-root}` — the home's path (empty when there is no home). */
  projectRoot: string;
  /** What the pack declared, or undefined when it declared nothing. */
  spec?: ProjectRuntimeSpec;
  /** Absolute path of the directory the pack wants, when it wants one. */
  target?: string;
  /** True when the pack needs a runtime and it is not there. */
  missing: boolean;
  /** Whether an install or refresh may write here on the branch asked about. */
  writable: boolean;
  /** The store's gate's reason when it may not. */
  why?: string;
  /** Why there can be no runtime here, when that is the answer — said, never hidden. */
  blocked?: string;
}

/** Does this home's method need a runtime, and is it there? */
export async function projectRuntimeStatus(ref: RuntimeHomeRef, branch?: string): Promise<ProjectRuntimeStatus> {
  const descriptor: MethodDescriptor = await methodOfHome(ref, branch);
  const spec = descriptor.projectRuntime;
  const base = { ...ref, storeId: ref.store, methodId: descriptor.id };
  let home: RuntimeHome;
  try {
    home = await runtimeHome(ref, branch);
  } catch (err) {
    // The one expected answer: this kind keeps no runtime here.
    if (!(err instanceof NoRuntimeHomeError)) throw err;
    return { ...base, projectRoot: "", ...(spec ? { spec } : {}), missing: false, writable: false, blocked: err.message };
  }
  const gate = { writable: home.writable, ...(home.why ? { why: home.why } : {}) };
  if (!spec) return { ...base, projectRoot: home.path, missing: false, ...gate };
  const target = path.join(home.path, spec.dir);
  // Where it REALLY is: `dir` is the pack's text, and the repository may hold a
  // link at it (pack-path.ts). Refused, naming the field, when it leaves.
  const real = await declaredPath(home.path, spec.dir, "projectRuntime.dir");
  let present: boolean;
  try {
    // With a `marker`, the directory alone is not the runtime (083).
    present = spec.marker
      ? (await fs.stat(await declaredPath(real, spec.marker, "projectRuntime.marker"))).isFile()
      : (await fs.stat(real)).isDirectory();
  } catch (err) {
    // ENOENT is the ordinary "not installed yet". Anything else is a real
    // problem with the user's repository and must not read as "not installed",
    // which would have BOS offer to write into a path it cannot see.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    present = false;
  }
  return { ...base, projectRoot: home.path, spec, target, missing: !present, ...gate };
}

export interface ProjectRuntimeInstall extends RuntimeHomeRef {
  storeId: string;
  projectRoot: string;
  target: string;
  /** Relative paths written now. */
  written: string[];
  /** `preserve` paths that already existed and were therefore left alone. */
  preserved: string[];
  /** Set when nothing could be done, with the reason. */
  blocked?: string;
}

/** Copy `from` into `target`, skipping anything under a `preserve` path that is
 *  already there. Returns what it wrote, relative to `target`.
 *
 *  Every write goes through the jail against `target`: the repository is not
 *  BOS's, and a link inside `_bmad/` (committed, or planted by a run) would
 *  carry a write outside it. A link in the SOURCE is never followed — only
 *  plain files and directories are copied. */
async function copyRuntime(
  source: string,
  target: string,
  preserve: Set<string>,
  rel = "",
  out: { written: string[]; preserved: string[] } = { written: [], preserved: [] },
): Promise<{ written: string[]; preserved: string[] }> {
  // NOT `.catch(() => [])`: a source the pack declared and BOS cannot read is a
  // broken pack, and reporting it as "nothing to copy" would leave the user with
  // a runtime that silently does not work.
  const entries = await fs.readdir(path.join(source, rel), { withFileTypes: true });

  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === ".git" || e.name === "__pycache__") continue;
    const childRel = rel ? `${rel}/${e.name}` : e.name;

    // A preserved path is written ONCE. After that it is the user's, and an
    // upgrade that rewrote it would revert committed team customisations.
    const isPreserved = [...preserve].some((p) => childRel === p || childRel.startsWith(`${p}/`));
    const to = await declaredPath(target, childRel, "projectRuntime.dir");
    if (isPreserved && (await exists(to))) {
      out.preserved.push(childRel);
      continue;
    }

    if (e.isDirectory()) {
      await fs.mkdir(to, { recursive: true });
      await copyRuntime(source, target, preserve, childRel, out);
      continue;
    }
    if (!e.isFile()) continue;
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(path.join(source, childRel), to);
    out.written.push(childRel);
  }
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Install (or refresh) a home's runtime, through the store's write gate.
 *
 * Called on bind (`bindingChanged`), by the explicit tool and Setup's button,
 * and by `refreshProjectRuntimes`. With no feature branch the gate refuses and
 * NOTHING is written — the base checkout is never a target (050 FR-013).
 *
 * Idempotent: re-running refreshes the pack's own files and leaves every
 * `preserve` path exactly as the user left it.
 */
export async function installProjectRuntime(ref: RuntimeHomeRef, branch?: string): Promise<ProjectRuntimeInstall> {
  const status = await projectRuntimeStatus(ref, branch);
  const base = { ...ref, storeId: ref.store, projectRoot: status.projectRoot, target: status.target ?? "", written: [], preserved: [] };

  if (status.blocked) return { ...base, blocked: status.blocked };
  if (!status.spec || !status.target) {
    return { ...base, blocked: `"${status.methodId}" declares no project runtime, so there is nothing to install.` };
  }
  if (!status.writable) return { ...base, blocked: status.why ?? `"${ref.store}" cannot be written on this branch.` };

  if (!methodPackRoot(status.methodId)) {
    return { ...base, blocked: `"${status.methodId}" is registered without a pack root, so its runtime cannot be located.` };
  }
  // The active upstream release's runtime first, then the pack's (074 FR-006).
  const { methodContentRoots } = await import("./releases");
  let source = "";
  for (const root of await methodContentRoots(status.methodId)) {
    // Through the jail: a pack's `runtime` that is a link to ~/.ssh would
    // otherwise be copied, file by file, into the user's repository.
    source = await declaredPath(root, status.spec.from, "projectRuntime.from");
    if (await exists(source)) break;
  }
  if (!(await exists(source))) {
    // The same class as a declared-but-absent templates dir: reported by name,
    // never as an empty success.
    return { ...base, blocked: `"${status.methodId}" declares a project runtime at "${status.spec.from}", which it does not ship.` };
  }

  const target = await declaredPath(status.projectRoot, status.spec.dir, "projectRuntime.dir");
  await fs.mkdir(target, { recursive: true });
  const { written, preserved } = await copyRuntime(source, target, new Set(status.spec.preserve ?? []));
  // 075 FR-008: the method's own config, from the stored setup and module
  // selection, rendered by the pack — so its scripts find what they read.
  written.push(...(await renderMethodConfig(status.methodId, status.projectRoot, status.target)));

  logger().info(COMPONENT, "method runtime installed", {
    store: ref.store,
    project: ref.project,
    branch,
    methodId: status.methodId,
    projectRoot: status.projectRoot,
    dir: status.spec.dir,
    written: written.length,
    preserved: preserved.length,
  });
  return { ...base, target: status.target, written, preserved };
}

/** One sentence for a person. Names the REPOSITORY, because that is the fact
 *  someone needs to agree to — not the store, which they were already looking
 *  at. */
export function describeProjectRuntime(s: ProjectRuntimeStatus): string {
  if (s.blocked) return s.blocked;
  if (!s.spec) return "";
  if (!s.missing) return `${s.methodId}'s ${s.spec.dir}/ is installed in ${s.projectRoot}.`;
  return (
    `${s.methodId} needs its ${s.spec.dir}/ directory in ${s.projectRoot}, and it is not there. ` +
    (s.writable
      ? "Installing it writes there on the active feature branch."
      : `It cannot be installed now: ${s.why ?? "the store cannot be written on this branch"}.`) +
    ` Until it is, this method's skills that shell out to ${s.spec.dir}/ will fail.`
  );
}

/** Render the method's config into `runtimeDir` through its pack's source, if
 *  the pack renders one (075 FR-006). Returns the files written, relative. */
async function renderMethodConfig(methodId: string, projectRoot: string, runtimeDir: string): Promise<string[]> {
  const { methodReleasePack, getMethod } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const { methodSource } = await import("./sources");
  const source = methodSource(pack);
  if (!source?.renderConfig) return [];
  const { methodContentRoots } = await import("./releases");
  const { readSetupAnswers } = await import("./setup");
  const { selectedModules } = await import("./modules");
  const descriptor = getMethod(pack);
  const out = await source.renderConfig({
    roots: await methodContentRoots(pack),
    projectRoot,
    runtimeDir,
    selected: descriptor ? await selectedModules(descriptor) : [],
    answers: await readSetupAnswers(pack),
  });
  return out.written;
}

/** Every home whose method reads `pack`'s content (the pack itself, or a fork
 *  of it), by what each actually resolves to: a `user-specs` store's Projects,
 *  a registered repository, an item store. A marketplace store is skipped —
 *  its items are listed as their own `item-<id>` stores. */
export async function homesGovernedBy(pack: string, branch?: string): Promise<RuntimeHomeRef[]> {
  const { methodReleasePack } = await import("./registry");
  const { MethodNotInstalledError } = await import("./resolve");
  const { kindOf } = await import("@/lib/specs/store-kind");
  const { listProjects } = await import("@/lib/specs/projects");
  const out: RuntimeHomeRef[] = [];
  const governs = async (ref: RuntimeHomeRef): Promise<boolean> => {
    try {
      return methodReleasePack((await methodForStore(ref.store, ref.project, branch)).id) === pack;
    } catch (err) {
      // A store bound to a method that is not installed governs nothing here.
      if (err instanceof MethodNotInstalledError) return false;
      throw err;
    }
  };
  for (const store of await listStores(branch)) {
    const kind = kindOf(store);
    if (kind === "system" || kind === "marketplace") continue;
    if (kind === "user-specs") {
      for (const p of await listProjects(store.id, { branch })) if (await governs({ store: store.id, project: p.id })) out.push({ store: store.id, project: p.id });
      continue;
    }
    if (await governs({ store: store.id })) out.push({ store: store.id });
  }
  return out;
}

export interface RuntimeRefresh {
  refreshed: ProjectRuntimeInstall[];
  /** Homes with the runtime that could not be written on this branch — said,
   *  so a caller can tell the user their config there is not yet current. */
  skipped: { home: RuntimeHomeRef; why: string }[];
}

/** Re-install the runtime — scripts and rendered config — where it is already
 *  present (075 FR-008), on `branch`, through the gate. A home without it is
 *  left to the bind; a home the gate refuses is reported, not written. */
export async function refreshProjectRuntimes(pack: string, branch?: string): Promise<RuntimeRefresh> {
  const out: RuntimeRefresh = { refreshed: [], skipped: [] };
  for (const ref of await homesGovernedBy(pack, branch)) {
    const st = await projectRuntimeStatus(ref, branch);
    if (!st.spec || st.missing || st.blocked) continue;
    const r = await installProjectRuntime(ref, branch);
    if (r.blocked) out.skipped.push({ home: ref, why: r.blocked });
    else out.refreshed.push(r);
  }
  return out;
}
