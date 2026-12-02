// 046 T004 — register BOS's in-tree spec-kit pack (FR-008, FR-009 / ADR-1).
//
// A THIN SOURCE RESOLVER, not a second registration sequence. It answers one
// question — where is the built-in pack on disk — and hands the answer to the
// SAME sequence 045 FR-012 uses for a marketplace pack. SC-005 means "no second
// registration sequence", not "no new file".
//
// 045 FR-013a's origin gate never triggers here. It applies only to packs
// carrying a `plugin/` facet, and this one has none: the gate is not skipped,
// it does not apply.

import "server-only";
import { readFileSync, readdirSync, existsSync } from "fs";
import path from "path";
import { getMethod, methodOrigin, methodPackRoot, registerMethod } from "./registry";
import { methodSource, registerMethodSource } from "./sources";
import { speckitSource } from "./speckit/source";
import { registerPackAgentRoot } from "@/lib/agent/subagents/roots";
import type { MethodManifest } from "./install";

export const BUILTIN_PACK_ID = "spec-kit";

/** Resolved against the RUNNING tree: a preview worktree has its own copy, and
 *  a pack read from base while code runs from the worktree would pair a
 *  feature branch's pipeline with base's templates. */
export function builtinPackRoot(): string {
  return path.join(process.cwd(), "seed", "method-packs", BUILTIN_PACK_ID);
}

/** The built-in descriptor, read from the pack's own method.json.
 *
 *  Synchronous on purpose: resolveMethod is a pure, sync function called from
 *  every store/Project resolution, and making it async to read one small JSON
 *  file at boot would ripple through the pipeline for no benefit. The file is
 *  in BOS's own tree, read once, and cached.
 *
 *  046 T006 deleted the TypeScript descriptor this replaces. Keeping it as a
 *  fallback would have moved the two-code-paths problem rather than removed it
 *  — the fallback is what would get read whenever the pack failed to load,
 *  which is exactly when you want to hear about it. */
let cached: MethodManifest | undefined;
export function loadBuiltinDescriptor(): MethodManifest {
  if (!cached) cached = JSON.parse(readFileSync(path.join(builtinPackRoot(), "method.json"), "utf8")) as MethodManifest;
  return cached;
}

/** Test-only: drop the cached descriptor. */
export function __resetBuiltinDescriptorForTest(): void {
  cached = undefined;
  cachedFlavors = undefined;
}

/** The running tree's revision, recorded in Provenance.version (FR-018) so a
 *  copied pack skill can be told apart from one seeded by an older tree. */
export function builtinPackVersion(manifest: MethodManifest): string {
  return process.env.BOS_VERSION_LABEL || manifest.version;
}

/** Register the in-tree pack: descriptor, agent root, template mount, and the
 *  dedicated skill-seeding step.
 *
 *  Idempotent — re-registration is how a pack upgrade lands, and unit tests
 *  call it directly rather than booting instrumentation. */
export async function registerBuiltinPack(): Promise<MethodManifest> {
  registerBuiltinPackParts({ force: true });
  return loadBuiltinDescriptor();
}

/** A pack's flavors (090): `flavors/<id>/method.json`, each a descriptor of its
 *  own with its own root — its templates and skills are not the pack's. A
 *  pack's named workflows share ONE descriptor (049), so a flavor whose phases
 *  differ cannot be one of them; it is registered as a fork is, beside the
 *  pack. Written for packs in general; installed packs call it when they ship
 *  flavors of their own. */
export function readPackFlavors(packRoot: string): Array<{ manifest: MethodManifest; root: string }> {
  const dir = path.join(packRoot, "flavors");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(path.join(dir, e.name, "method.json")))
    .map((e) => {
      const root = path.join(dir, e.name);
      return { manifest: JSON.parse(readFileSync(path.join(root, "method.json"), "utf8")) as MethodManifest, root };
    });
}

let cachedFlavors: Array<{ manifest: MethodManifest; root: string }> | undefined;

/** Everything registering the built-in pack means, in one place: the vanilla
 *  method, its flavors, its upstream source (Updates, 074) and its agent root.
 *  The boot step and the repair path (`ensureBuiltinMethod`) both call this —
 *  two functions for one registration, one of them doing half the job, is the
 *  bug `registerBuiltinPackAgents`' note records. Without `force`, a part
 *  already registered with its root is left as it is. */
export function registerBuiltinPackParts(opts: { force?: boolean } = {}): void {
  const manifest = loadBuiltinDescriptor();
  const packRoot = builtinPackRoot();
  // Registered BY THE BUILT-IN PACK, with its root: anything else holding a
  // built-in id (a test's fixture — the registry refuses every installed pack
  // and fork, S2) is replaced, never taken for the built-in.
  const registered = (id: string) => !!getMethod(id) && !!methodPackRoot(id) && methodOrigin(id) === "builtin";
  // With the pack root recorded, so pack-relative `templates` resolve against
  // the pack rather than against BOS's source tree.
  if (opts.force || !registered(manifest.id)) registerMethod(manifest, packRoot, undefined, "builtin");
  cachedFlavors ??= readPackFlavors(packRoot);
  // A flavor reads the pack's releases (091): its upstream content — the same
  // commands, rendered for its homes — is staged under `flavors/<id>/` of each.
  for (const f of cachedFlavors) if (opts.force || !registered(f.manifest.id)) registerMethod(f.manifest, f.root, manifest.id, "builtin");
  if (opts.force || !methodSource(manifest.id)) registerMethodSource(manifest.id, speckitSource);
  registerBuiltinPackAgents(manifest);
}

/** Register the built-in pack's AGENT ROOT, when it ships one. Since 089 it
 *  does not: BOS's design roles serve every method, so they are seeded core
 *  agents. Kept, because registering a pack means its method AND its agents.
 *
 *  SEPARATE, AND SYNCHRONOUS, so the repair path can do it too. Registering the
 *  pack used to happen in exactly one place — `registerBuiltinPack`, from
 *  instrumentation — while `ensureBuiltinMethod` (the repair every route calls,
 *  because routes get their own module instances under Next) registered the
 *  METHOD alone. An instance that had not run instrumentation therefore
 *  resolved spec-kit perfectly and had no idea the pack ships agents: Settings
 *  → Agents showed none of them, and neither did delegation from that instance.
 *  Two functions for one registration, one of them doing half the job.
 *
 *  Idempotent (a Map.set keyed by pack id) and deliberately NOT memoised: a
 *  cached "already done" flag is per-module-instance state of exactly the kind
 *  this bug was made of, and the cost is one `statSync` of BOS's own tree.
 *
 *  A pack with no `agents/` directory registers no root — an absence, not a
 *  failure; spec-kit has one, a future built-in pack need not. */
export function registerBuiltinPackAgents(manifest: MethodManifest = loadBuiltinDescriptor()): void {
  const agentsDir = path.join(builtinPackRoot(), manifest.agentsDir ?? "agents");
  if (!existsSync(agentsDir)) return;
  registerPackAgentRoot({
    packId: manifest.id,
    path: agentsDir,
    label: manifest.label,
    visibility: manifest.agentVisibility ?? "picker",
  });
}
