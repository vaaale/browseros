// 045 T024 — installing and uninstalling a method pack (FR-012, FR-013a).
//
// A pack is an ordinary item with a `method/` facet (035: install copies
// nothing, it is one symlink). Installing it registers three things —
// descriptor, agent root, template mount — and uninstalling MUST remove all
// three. That symmetry is why unregisterMount had to exist (T002): without it
// an uninstalled pack's templates stay resolvable, which reads as "still
// installed".

import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { unregisterMount } from "@/os/vfs";
import { logger } from "@/lib/logging/server-logger";
import { registerMethod, unregisterMethod, getMethod, listMethods, methodOrigin, methodPackRoot, MethodSchemaError } from "./registry";
import { parseJson } from "@/os/json-file";
import { registerPackAgentRoot, unregisterPackAgentRoot, unregisterAllPackAgentRoots } from "@/lib/agent/subagents/roots";
import { normalizeModules, type MethodDescriptor } from "./types";
import { pathExists } from "@/os/path-exists";
import { declaredPath } from "./pack-path";

const COMPONENT = "specs.method.install";

/** `method/method.json` — the descriptor, plus where the pack keeps its parts. */
export interface MethodManifest extends MethodDescriptor {
  /** Agents directory relative to the pack root; defaults to "method/agents". */
  agentsDir?: string;
  /** Whether the pack's agents appear in the picker. Defaults to "picker". */
  agentVisibility?: "picker" | "delegate-only";
}

/** Read a pack's descriptor from its installed item. */
/** Where an installed item's method pack lives: its `method/` facet, beside
 *  the item's other facets — never the item root (see installMethodPack). The
 *  one place this rule is stated. */
export function packRootFor(itemPath: string): string {
  return path.join(itemPath, "method");
}

export async function readMethodManifest(itemPath: string): Promise<MethodManifest> {
  const file = path.join(packRootFor(itemPath), "method.json");
  return parseJson(await fs.readFile(file, "utf8"), `method pack manifest ${file}`) as MethodManifest;
}

/** The id of the method pack registered FROM this item, or undefined when none
 *  is (e.g. its manifest could not be read when BOS started). Asked of the
 *  registry, not the manifest: the manifest may have changed or become
 *  unreadable since the pack registered, and a guess unregisters the wrong pack. */
export function registeredPackIdForItem(itemPath: string): string | undefined {
  const root = packRootFor(itemPath);
  return listMethods().find((m) => methodPackRoot(m.id) === root)?.id;
}

export interface InstallMethodInput {
  itemId: string;
  itemPath: string;
  facets: { plugin: boolean; service?: boolean };
  origin: "local" | "marketplace";
  marketplaceId?: string;
}

/** The pack's agent roots, reconciled with its module selection (048 FR-006,
 *  075 FR-004): every root the pack registered is dropped first, then one per
 *  SELECTED module that declares an agents directory (or the flat pack's one
 *  root) is registered — so deselecting a module removes its agents at once,
 *  not at the next restart. */
export async function registerModuleAgentRoots(manifest: MethodManifest, packRoot: string): Promise<void> {
  unregisterAllPackAgentRoots(manifest.id);
  const { activeModules, moduleAgentsDir } = await import("./modules");
  const modules = await activeModules(manifest);
  const modulesWithNoAgents: string[] = [];
  if (normalizeModules(manifest.modules).length > 0) {
    for (const mod of modules) {
      const rel = moduleAgentsDir(mod);
      if (!rel) continue; // a module of skills only (075) — nothing to register
      // Checked through the jail, registered as the pack names it: an agent
      // root is read for as long as the pack is installed, under its own path.
      await declaredPath(packRoot, rel, `modules[${mod.id}].agentsDir`);
      const dir = path.join(packRoot, rel);
      // Skipped, but NOT silently — see the report below. A module whose agents
      // directory is absent contributes nothing, and `continue` alone made that
      // indistinguishable from a module that contributed successfully.
      if (!(await pathExists(dir))) {
        modulesWithNoAgents.push(`${mod.id} -> ${rel}`);
        continue;
      }
      registerPackAgentRoot({
        packId: `${manifest.id}:${mod.id}`,
        path: dir,
        label: `${manifest.label} — ${mod.label ?? mod.id}`,
        visibility: mod.visibility ?? manifest.agentVisibility ?? "picker",
      });
    }
  } else {
    await declaredPath(packRoot, manifest.agentsDir ?? "agents", "agentsDir");
    const agentsDir = path.join(packRoot, manifest.agentsDir ?? "agents");
    if (await pathExists(agentsDir)) {
      registerPackAgentRoot({ packId: manifest.id, path: agentsDir, label: manifest.label, visibility: manifest.agentVisibility ?? "picker" });
    }
  }
  // Reported, not refused: a module whose declared agents directory is absent
  // is one the user can select and that then contributes no agents — the
  // class that once hid BMAD declaring `bmb` and `cis` while shipping neither.
  if (modulesWithNoAgents.length) {
    logger().warn(COMPONENT, "selected modules declare an agents directory the pack does not ship", { packId: manifest.id, modules: modulesWithNoAgents });
  }
}

/** Register a pack's descriptor, agent root and template mount.
 *
 *  Throws ItemOriginRefusedError when the pack's item ships code — a plugin, a
 *  service, or the descriptor's executable `tools` — from a marketplace and no
 *  consent is recorded for it — the one item consent policy
 *  (057 FR-005a, src/system/items/origin-opt-in.ts) — REFUSING rather than
 *  installing-and-warning, because a warning beside an already-completed install
 *  is not a gate. */
export async function installMethodPack(input: InstallMethodInput): Promise<MethodDescriptor> {
  const manifest = await readMethodManifest(input.itemPath);

  const { assertMayRunItemCode, declaresMethodTools } = await import("@/system/items/origin-opt-in");
  await assertMayRunItemCode({
    id: input.itemId,
    // Its `tools` are read from the manifest being registered — the one this
    // registration would put on run_command's PATH.
    facets: { plugin: input.facets.plugin, service: input.facets.service ?? false, tools: declaresMethodTools(manifest) },
    origin: input.origin,
    marketplaceId: input.marketplaceId,
  });

  // THE PACK ROOT is `<item>/method`, not the item root.
  //
  // `templates` and `agentsDir` are documented as PACK-relative, and the
  // built-in pack's root IS its directory (seed/method-packs/spec-kit). For an
  // installed item the pack lives one level down, inside the `method/` facet,
  // beside the item's app/services/plugin facets. Resolving pack-relative paths
  // against the ITEM root instead puts every one of them one directory too
  // high — and because the built-in pack is the only one exercised in-tree,
  // nothing noticed until a real item layout existed to install.
  const packRoot = packRootFor(input.itemPath);

  // Registration validates schemaVersion and refuses an unsupported one,
  // naming both versions (SC-015). Do it FIRST: a pack that cannot register
  // must not leave an agent root or a mount behind. Recording the root here is
  // what lets remountMethodTemplates resolve `templates` correctly — without
  // it, spec-mount falls back to the item root and mounts a path that does not
  // exist.
  // The descriptor's STRUCTURE is checked here too, where it enters BOS (081
  // D7): the validator ran only behind the workflow editor, and a pack whose
  // `requires` named a missing phase installed cleanly and then threw for every
  // unit it evaluated.
  const { validateDescriptor } = await import("./validate");
  const problems = validateDescriptor(manifest);
  if (problems.length) {
    throw new MethodSchemaError(`Method "${manifest.id}" does not validate: ${problems.map((p) => p.message).join(" ")}`);
  }
  // Where its pack-relative paths REALLY lead, before anything registers: the
  // validator judged their text, and a pack's `templates` (or `runtime`, or
  // `agents`) may be a symbolic link out of the pack (pack-path.ts).
  await assertPackPathsInside(manifest, packRoot);
  // The built-in pack first, in THIS module instance: its ids (spec-kit and its
  // flavors) are then held by BOS, and the registry refuses them to an item,
  // naming them (S2). Registered as this ITEM's, so another item cannot take
  // the id either, and `builtin` comes from that — never from the manifest.
  const { ensureBuiltinMethod } = await import("./resolve");
  ensureBuiltinMethod();
  // A method id names the method's config folder, `system/config/<id>/` (its
  // Setup answers, its module selection) — the folder `itemConfigDir` gives
  // the ITEM of that id. So a pack may take its own item's id (bmad, openspec)
  // and never another installed item's (the mirror of
  // `assertItemIdIsNoOtherMethod`, which guards the other direction).
  if (manifest.id !== input.itemId) {
    const { isItemInstalled } = await import("@/system/items/installed");
    if (await isItemInstalled(manifest.id)) {
      throw new MethodSchemaError(
        `The method pack in item "${input.itemId}" declares the method id "${manifest.id}", which is the id of another installed item, "${manifest.id}": ` +
          `the two would share one config folder. Give the method an id of its own (its item's id, "${input.itemId}", is always free to it).`,
      );
    }
  }
  registerMethod(manifest, packRoot, undefined, `item:${input.itemId}`);

  await registerModuleAgentRoots(manifest, packRoot);

  const { remountMethodTemplates } = await import("@/lib/specs/spec-mount");
  await remountMethodTemplates();

  // 048 T008 / FR-005 — the overlay's VFS mount. Created at install so BMB has
  // somewhere to write from its first run; the pack root itself stays
  // ReadonlyFS and must never be writable.
  //
  // ONE prefix per pack: /Methods/<id>/templates (045) and /Methods/<id>/overlay
  // (here). An earlier draft used /MethodPacks/<id>, giving one pack two
  // unrelated VFS prefixes.
  // The pack's skills are NOT seeded anywhere (073): they are read in place
  // from `<packRoot>/skills` by `skills/method-skills.ts`, and reach a run
  // through `selectRunSkills` — the run's work context, or the agent's own
  // `methods:` (a pack's own agent always has its pack).

  const { ensureOverlay, overlayAgentsDir } = await import("./overlay");
  await ensureOverlay(manifest.id);
  const { registerMount } = await import("@/os/vfs");
  const { LocalFS } = await import("@/os/fs/local-fs");
  // LocalFS, NOT SpecFS: the overlay is deliberately not git-backed. US3 needs
  // customisations to survive a pack upgrade, which this satisfies; git-backing
  // would couple a user's agent edits to BOS's feature-branch machinery for no
  // stated requirement. Revisit if versioned customisation is ever wanted —
  // it is a swap of backend, not a change of shape.
  registerMount(`/Methods/${manifest.id}/overlay`, new LocalFS(path.dirname(overlayAgentsDir(manifest.id))));

  // A `roles` entry naming an agent nobody provides is silent rot: the binding
  // looks declared, `filterAllowed`-style lookups drop it with no error, and the
  // pack simply never delegates that role. Report it at install, where the
  // cause is visible, rather than at the moment a delegation quietly does
  // nothing. Reported, not refused — a role may legitimately bind to a BOS
  // capability agent this scan cannot see.
  const dangling = await danglingRoles(manifest);
  if (dangling.length) {
    logger().warn(COMPONENT, "method pack declares roles with no resolvable agent", {
      packId: manifest.id,
      roles: dangling.map((d) => `${d.role} -> ${d.agentId}`),
    });
  }

  // The same class of silent rot, one field over. A pack may declare a templates
  // directory it does not ship, and nothing noticed: the mount registers fine and
  // only fails when something first lists it. BMAD shipped in exactly that state
  // for as long as it has existed, while its own driver skill told five phases to
  // author against that mount.
  //
  // Git is why it stayed invisible — an empty directory cannot be committed, so
  // there was no missing file and no deletion to see. Only a check against the
  // INSTALLED tree can catch it, which is here.
  //
  // Reported, not refused, exactly like `roles`: a pack is perfectly usable
  // without templates, and refusing to install over it would be worse than
  // saying so.
  const missingTemplates = await missingTemplatesDir(manifest, packRoot);
  if (missingTemplates) {
    logger().warn(COMPONENT, "method pack declares a templates directory it does not ship", {
      packId: manifest.id,
      declared: manifest.templates,
      resolved: missingTemplates,
    });
  }

  logger().info(COMPONENT, "method pack installed", { packId: manifest.id, itemId: input.itemId });
  return manifest;
}

/** Register the built-in pack, every installed pack and the user's workflows in
 *  THIS module instance — the one path every method route takes before it asks
 *  the registry about an id it was given. A route's module instance starts with
 *  an empty registry (`ensureInstalledMethodPacks`), so asking first answered
 *  "No installed method" for a pack that is installed. */
export async function ensureMethodsRegistered(): Promise<void> {
  const { ensureBuiltinMethod } = await import("./resolve");
  ensureBuiltinMethod();
  await ensureInstalledMethodPacks();
}

/** The method registered under `id`, after `ensureMethodsRegistered`. */
export async function registeredMethod(id: string): Promise<MethodDescriptor | undefined> {
  await ensureMethodsRegistered();
  return getMethod(id);
}

/** Refuse an item id that is a method id ANOTHER source registered — another
 *  item's pack, BOS's built-in pack, a workflow of the user's — naming both:
 *  the item would share `system/config/<id>/` with that method (the mirror of
 *  the check in `installMethodPack`). An item whose own pack registered the id
 *  is the normal case and passes. Called where an item's link is made
 *  (`installItemLink`) and, before anything is written, by `installItem`. */
export async function assertItemIdIsNoOtherMethod(itemId: string): Promise<void> {
  await ensureMethodsRegistered();
  const origin = methodOrigin(itemId);
  if (origin === undefined || origin === `item:${itemId}`) return;
  const holder =
    origin === "builtin" ? "BOS's built-in method pack" : origin === "user" ? "one of your own workflows" : origin.startsWith("item:") ? `the method pack in item "${origin.slice(5)}"` : "another registration";
  throw new MethodSchemaError(
    `Cannot install item "${itemId}": "${itemId}" is the id of a method registered by ${holder}, and the two would share one config folder. Give the item another id.`,
  );
}

/** Every path the pack declares relative to ITS OWN root, through the jail —
 *  throws, naming the field, for one whose real location is outside the pack. */
async function assertPackPathsInside(manifest: MethodManifest, packRoot: string): Promise<void> {
  const fields: Array<[string, string | undefined]> = [
    ["templates", manifest.templates],
    ["agentsDir", manifest.agentsDir],
    ["tools.dir", manifest.tools?.dir],
    ["projectRuntime.from", manifest.projectRuntime?.from],
    ...manifest.phases.map((p): [string, string | undefined] => [`phases[${p.id}].instructions`, p.instructions]),
    ...normalizeModules(manifest.modules).map((m): [string, string | undefined] => [`modules[${m.id}].agentsDir`, m.agentsDir]),
  ];
  for (const [field, rel] of fields) if (rel !== undefined) await declaredPath(packRoot, rel, field);
}

/** The resolved path of a declared-but-absent templates directory, or undefined
 *  when the pack declares none or ships what it declared.
 *
 *  Absent and not-declared are DIFFERENT states and only the first is a mistake,
 *  which is why `templates` became optional rather than this check being lenient. */
export async function missingTemplatesDir(
  descriptor: MethodDescriptor,
  packRoot: string,
): Promise<string | undefined> {
  if (!descriptor.templates) return undefined;
  const abs = path.join(packRoot, descriptor.templates);
  // Through the jail: a `templates` that is a link out of the pack is refused
  // here, at install, rather than mounted at /Methods/<id>/templates.
  const real = await declaredPath(packRoot, descriptor.templates, "templates");
  try {
    return (await fs.stat(real)).isDirectory() ? undefined : abs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return abs;
    // Unreadable is NOT absent. Reporting it as missing would send someone
    // looking for a directory that is right there behind a permissions problem.
    throw err;
  }
}

/** Remove every registration installMethodPack made.
 *
 *  Idempotent: each step reports whether it removed anything, and none throws
 *  on an absent registration, so a partially-installed pack can still be
 *  cleaned up. */
export class BuiltinMethodUninstallError extends Error {
  constructor(packId: string) {
    super(
      `"${packId}" is BrowserOS's built-in spec method and cannot be uninstalled: bos-system-specs is permanently bound to it. ` +
        `Upgrading it is fine; removing it would leave the system store with no method at all.`,
    );
  }
}

export async function uninstallMethodPack(packId: string): Promise<void> {
  // A modular pack registered one root PER MODULE, keyed `<packId>:<moduleId>`,
  // so removing the bare packId would leave every module's root behind.
  unregisterAllPackAgentRoots(packId);
  // The overlay's MOUNT goes; the overlay's CONTENT stays. A user's
  // customisations outliving an uninstall is deliberate — reinstalling the pack
  // restores them rather than silently discarding work (removeOverlay exists
  // for an explicit "discard my customisations" action).
  unregisterMount(`/Methods/${packId}/overlay`);
  // FR-009 scopes "no builtin special-casing" to REGISTRATION and RESOLUTION.
  // This refusal is itself a builtin special case, and is required: there is
  // no Marketplace row to click, but the registry API is reachable from any op
  // that enumerates packs.
  // The REGISTRY's word for who registered it (S2) — a pack's own
  // `"builtin": true` is never read, so it cannot make itself unremovable.
  if (methodOrigin(packId) === "builtin") throw new BuiltinMethodUninstallError(packId);
  unregisterMethod(packId);
  unregisterPackAgentRoot(packId);
  unregisterMount(`/Methods/${packId}/templates`);
  logger().info(COMPONENT, "method pack uninstalled", { packId });
}

/** Store ids currently bound to a method — used to warn before uninstalling it
 *  (FR-016 / SC-011). A store left pointing at a removed pack must render
 *  "method not installed", never silently fall back to spec-kit and
 *  reinterpret its content. */
export async function storesBoundTo(packId: string): Promise<string[]> {
  const { listStores } = await import("@/lib/specs/stores");
  const { listProjects } = await import("@/lib/specs/projects");
  const bound: string[] = [];
  for (const store of await listStores()) {
    if (store.method === packId) {
      bound.push(store.id);
      continue;
    }
    if (store.owner === "item") continue;
    // A store that cannot be enumerated must not silently report "nothing is
    // bound here" — that is the answer that lets an uninstall proceed.
    for (const project of await listProjects(store.id)) {
      if (project.method === packId) bound.push(`${store.id}/${project.id}`);
    }
  }
  return bound;
}

/** `roles` entries whose agent no root provides.
 *
 *  Checked against DELEGATABLE agents, not picker-visible ones: a pack's cast
 *  is routinely `delegate-only`, which is exactly the case this must not
 *  report as missing. */
export async function danglingRoles(descriptor: MethodDescriptor): Promise<Array<{ role: string; agentId: string }>> {
  const entries = Object.entries(descriptor.roles ?? {});
  if (entries.length === 0) return [];
  const { listDelegatableAgents } = await import("@/lib/agent/subagents/store");
  // NOT `.catch(() => [])`. An empty set makes EVERY role look dangling, so a
  // failed agent scan would be reported as "this pack's entire cast is broken"
  // — a confident, wrong diagnosis pointing at the pack instead of the scan.
  const known = new Set((await listDelegatableAgents()).map((a) => a.id));
  return entries.filter(([, agentId]) => !known.has(agentId)).map(([role, agentId]) => ({ role, agentId }));
}

export function isMethodInstalled(id: string): boolean {
  return getMethod(id) !== undefined;
}

/** The pack that WOULD provide `agentId`, if a store still references a method
 *  that is no longer installed (FR-016).
 *
 *  Best-effort and deliberately cheap: it consults the bindings, not the
 *  uninstalled pack's files (which are gone). Its only job is to turn "no
 *  matching agent" — which sends the reader hunting for a typo — into "that
 *  pack is not installed", which is the actual cause. */
export async function missingPackForAgent(agentId: string): Promise<string | undefined> {
  const { listStores } = await import("@/lib/specs/stores");
  const { listProjects } = await import("@/lib/specs/projects");
  const referenced = new Set<string>();
  for (const store of await listStores()) {
    if (store.method) referenced.add(store.method);
    if (store.owner === "item") continue;
    for (const p of await listProjects(store.id)) if (p.method) referenced.add(p.method);
  }
  for (const id of referenced) {
    if (!isMethodInstalled(id)) {
      // We cannot enumerate an uninstalled pack's agents, so any unresolved
      // agent id is attributed to the missing pack rather than guessed at.
      void agentId;
      return id;
    }
  }
  return undefined;
}

/** Memoized PER DATA ROOT, not per process. The boot pass and the lazy ensure
 *  share it, so whichever module instance runs first does the work and the other
 *  is a no-op — but `dataDir()` is env-driven and BOS moves it at runtime (a
 *  feature-branch data clone, a per-user container, a test's sandbox).
 *
 *  A single process-wide promise meant the FIRST root to be scanned was the only
 *  one ever registered: every later root got the first one's answer. That is the
 *  same defect `reconcileInstalledItemAssets` and the agent store's `seededRoots`
 *  were each fixed for, and it got worse when user workflows joined this pass —
 *  they live under `data/`, so the cached result then carried one root's forks
 *  into another's registry. */
const installedPacksReady = new Map<string, Promise<string[]>>();

/** Ensure installed packs are registered IN THIS MODULE INSTANCE.
 *
 *  The boot pass alone is not enough. Next.js gives the instrumentation hook and
 *  route handlers SEPARATE module instances, so a registry populated at boot is
 *  not the registry a route reads: the log said "installed method packs
 *  registered" while /api/methods returned only spec-kit.
 *
 *  ensureBuiltinMethod already self-heals for exactly this reason, which is why
 *  spec-kit appeared and an installed pack did not. This is the same contract
 *  for packs — idempotent, safe from anywhere, and the thing that makes "is the
 *  pack registered" independent of which entry point you came through. */
export async function ensureInstalledMethodPacks(): Promise<string[]> {
  const root = dataDir();
  let pass = installedPacksReady.get(root);
  if (!pass) {
    // The built-in pack before anything else registers, so its ids are BOS's
    // in this module instance whatever ran first (S2).
    const { ensureBuiltinMethod } = await import("./resolve");
    ensureBuiltinMethod();
    pass = registerInstalledMethodPacks()
      .then(async (packs) => {
        // 051 T009 — the user's own workflows, AFTER the packs. After, because a
        // fork must not shadow a pack's id, and because an override can only
        // resolve once its base is registered. A bad one is reported and skipped
        // rather than aborting the pass: it is user-editable data reaching a gate
        // built for pack data, and one malformed file must not take every store
        // bound to a workflow down with it.
        const { registerUserWorkflows } = await import("./user-workflows");
        const { registered } = await registerUserWorkflows();
        return [...packs, ...registered];
      })
      .catch((err) => {
        installedPacksReady.delete(root); // a failed pass must not poison every later call
        throw err;
      });
    installedPacksReady.set(root, pass);
  }
  return pass;
}

/** Re-register every INSTALLED method pack at boot (048 / 045 FR-012).
 *
 *  installMethodPack runs on the install ACTION. Nothing re-ran it on startup,
 *  so a pack's descriptor, agent roots, template mount and overlay all lived
 *  only in the memory of the process that installed it: the pack worked until
 *  the first restart and then silently vanished, while its item symlink, its
 *  overlay and its marketplace entry all still said it was installed.
 *
 *  Services (`serviceRegistry().initialize()`) and bos-plugins
 *  (`loadAllPlugins()`) each already had a boot pass. Method packs did not —
 *  this is that pass, and it is deliberately the SAME entry point the install
 *  action uses rather than a parallel one.
 *
 *  Failures are contained per pack and reported: one malformed descriptor must
 *  not stop the others registering, and must not take boot down.
 */
export async function registerInstalledMethodPacks(): Promise<string[]> {
  const { listInstalledItems } = await import("@/system/items/installed");
  const registered: string[] = [];
  // NOT `.catch(() => [])`. If this scan fails, ZERO packs register — and the
  // only symptom is every bound store reporting "method not installed", naming
  // a pack that is installed and never the reason. Per-pack containment is the
  // loop below; a failure to enumerate at all is not contained, it is total.
  const items = await listInstalledItems().catch((err) => {
    logger().error(COMPONENT, "could not scan installed items — NO method packs will register", undefined, {
      error: (err as Error).message,
    });
    throw err;
  });
  for (const item of items) {
    if (!item.facets.method || item.broken) continue;
    try {
      const descriptor = await installMethodPack({
        itemId: item.id,
        itemPath: item.itemPath,
        facets: { plugin: item.facets.plugin, service: item.facets.service },
        origin: item.origin,
        marketplaceId: item.marketplaceId,
      });
      registered.push(descriptor.id);
    } catch (err) {
      // Includes ItemOriginRefusedError: a pack that needs a consent it does
      // not have must NOT silently re-register at boot.
      logger().warn(COMPONENT, "installed method pack failed to register at boot", {
        itemId: item.id,
        error: (err as Error).message,
      });
    }
  }
  if (registered.length) logger().info(COMPONENT, "installed method packs registered", { packs: registered });
  return registered;
}
