// 048 M3 / T011 — module selection (FR-006, FR-007).
//
// BMAD ships three independently-selectable bundles: BMM (the agile suite,
// selected by default, needs config), BMB (the builder) and CIS (five
// facilitators). A user installs BMM alone, or adds the others, and gets
// exactly the agents those modules contribute.
//
// SELECTION LIVES IN `itemConfigDir`, NOT in the descriptor and NOT in the
// overlay (ADR-4):
//   - the descriptor is PACK CONTENT, overwritten on every upgrade, so a
//     selection stored there would silently revert;
//   - the overlay is for user CONTENT, not settings — mixing them would mean
//     "discard my customisations" also resets which modules are installed.
// `itemConfigDir` is already "BOS-owned mutable config, seeded from the item's
// defaults at install" (`installed.ts:37`). That is exactly this.

import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { itemConfigDir } from "@/system/items/installed";
import { logger } from "@/lib/logging/server-logger";
import { readJsonFile } from "@/os/json-file";
import { writeFileAtomic } from "@/os/atomic-write";
import { closeSelection, isDefaultModule, normalizeModules, type MethodDescriptor, type ModuleSpec } from "./types";

const COMPONENT = "specs.method.modules";
const SELECTION_FILE = "modules.json";

function selectionPath(packId: string, root?: string): string {
  return path.join(itemConfigDir(packId, root), SELECTION_FILE);
}

/** Module ids selected. Falls back to the descriptor's defaults (one rule,
 *  `isDefaultModule`), so a pack installed before a selection existed behaves
 *  as its author intended. A REQUIRED module is always in. A selection file
 *  that cannot be read THROWS, naming it: read as "nothing selected" it would
 *  silently drop a method's skills. */
export async function selectedModules(descriptor: MethodDescriptor, root?: string): Promise<string[]> {
  const declared = normalizeModules(descriptor.modules);
  if (declared.length === 0) return [];
  const file = selectionPath(descriptor.id, root);
  const parsed = (await readJsonFile(file, `module selection ${file}`)) as { modules?: unknown } | undefined;
  const required = declared.filter((m) => m.required).map((m) => m.id);
  if (parsed === undefined) return declared.filter(isDefaultModule).map((m) => m.id);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.modules)) {
    throw new Error(`${file} is damaged: expected { "modules": [ … ] }`);
  }
  // Drop ids the pack no longer declares: an upgrade may remove a module.
  const valid = new Set(declared.map((m) => m.id));
  const chosen = parsed.modules.filter((m): m is string => typeof m === "string" && valid.has(m));
  return declared.map((m) => m.id).filter((id) => chosen.includes(id) || required.includes(id));
}

export interface ModuleSelection {
  /** What was actually recorded. */
  stored: string[];
  /** Ids the descriptor no longer declares. Dropped, and named. */
  dropped: string[];
}

/**
 * Record the selection. Ids the descriptor does not declare are DROPPED and
 * REPORTED — not refused.
 *
 * This threw until a pack removed a module and proved why it must not. BMAD
 * declared `bmb` and `cis` with agent directories it never shipped; removing the
 * declarations made every reinstall fail with "does not declare module(s): bmb,
 * cis", because the stored selection still named them. The user could not
 * reinstall, could not deselect them (the pack no longer offers them), and the
 * only way out was hand-editing `data/system/config/<pack>/modules.json` — a file
 * nothing surfaces.
 *
 * `selectedModules` above has always dropped stale ids on READ, for exactly this
 * reason, in a comment that says "an upgrade may remove a module". The write path
 * disagreeing with the read path is the whole bug: one of them was going to be
 * wrong, and the fatal one was.
 *
 * The refusal was guarding a real thing — "a typo would otherwise persist
 * silently and register nothing" — and the report is what that guard actually
 * needed. Silent was the problem, not permissive.
 */
export async function selectModules(descriptor: MethodDescriptor, ids: string[], root?: string): Promise<ModuleSelection> {
  const modules = normalizeModules(descriptor.modules);
  const declared = new Set(modules.map((m) => m.id));
  // A required module cannot be deselected (075), and what a selected module
  // implies comes with it (083).
  const stored = closeSelection(modules, ids);
  const dropped = ids.filter((id) => !declared.has(id));

  if (dropped.length) {
    logger().warn(COMPONENT, "module selection named modules the pack no longer declares", {
      packId: descriptor.id,
      dropped,
      declared: [...declared],
      stored,
    });
  }

  const dir = itemConfigDir(descriptor.id, root);
  await fs.mkdir(dir, { recursive: true });
  await writeFileAtomic(selectionPath(descriptor.id, root), JSON.stringify({ modules: stored }, null, 2) + "\n");
  return { stored, dropped };
}

/** The selected modules, as specs — what the install path turns into roots. */
export async function activeModules(descriptor: MethodDescriptor, root?: string): Promise<ModuleSpec[]> {
  const selected = new Set(await selectedModules(descriptor, root));
  return normalizeModules(descriptor.modules).filter((m) => selected.has(m.id));
}

/** A module's agents directory, relative to the PACK root — only when it
 *  declares one (075). */
export function moduleAgentsDir(module: ModuleSpec): string | undefined {
  return module.agentsDir;
}

/** A method's declared modules and its selection — a fork's are its base
 *  pack's, which is what its runs read (076 FR-006). */
export async function moduleState(methodId: string): Promise<{ pack: string; declared: ModuleSpec[]; selected: string[] }> {
  const { getMethod, methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const descriptor = getMethod(pack);
  if (!descriptor) throw new Error(`No installed method "${pack}".`);
  return { pack, declared: normalizeModules(descriptor.modules), selected: await selectedModules(descriptor) };
}

/** THE way a selection changes (075 FR-004): store it, then reconcile what it
 *  governs at once — the pack's module agent roots, and every project where
 *  the method's runtime is installed (its config names the selected modules).
 *  The install dialog, Build Studio's Setup and the agent all come here. A
 *  fork's id selects for its base pack (076 FR-006). */
export async function setModuleSelection(methodId: string, ids: string[], branch?: string): Promise<ModuleSelection & { notRefreshed?: { store: string; project?: string; why: string }[] }> {
  const { getMethod, methodPackRoot, methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const descriptor = getMethod(pack);
  const packRoot = methodPackRoot(pack);
  if (!descriptor || !packRoot) throw new Error(`No installed method "${pack}".`);
  const selection = await selectModules(descriptor, ids);
  const { registerModuleAgentRoots } = await import("./install");
  await registerModuleAgentRoots(descriptor, packRoot);
  const { refreshProjectRuntimes } = await import("./project-runtime");
  const { skipped } = await refreshProjectRuntimes(pack, branch);
  return skipped.length ? { ...selection, notRefreshed: skipped.map((x) => ({ ...x.home, why: x.why })) } : selection;
}
