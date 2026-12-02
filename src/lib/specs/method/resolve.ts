// 045 T017 — which method a store is bound to (FR-008, FR-008a).
//
// Precedence, most specific first:
//   1. project.json `method`   (per-Project override)
//   2. spec-store.json `method` (per-store binding)
//   3. the global default       (per-USER, not per-deployment — `data/` is a
//      per-user volume under Bastion, so one user's default must not move
//      another's stores; FR-008a)
//   4. "spec-kit"
//
// Absent everywhere ⇒ spec-kit, so nothing changes for an existing store that
// has never heard of this feature. That fallback is what makes SC-001 parity a
// property of real deployments and not just of the test corpus.

import { getMethod, listMethods } from "./registry";
// Not circular: workflows.ts reads the registry, never this module.
import { resolveWorkflow, WorkflowNotFoundError, WorkflowAmbiguousError } from "./workflows";
import { registerBuiltinPackParts } from "./builtin-pack";
import type { MethodDescriptor } from "./types";
import type { StoreKind } from "../store-kind";

export const DEFAULT_METHOD_ID = "spec-kit";

/** Register the built-in descriptor if it is not already present.
 *
 *  Idempotent and safe to call from anywhere. T006a registers at boot so a
 *  cold start is correct, but unit tests and one-off scripts never run
 *  instrumentation — and a missing descriptor there would surface as a store
 *  that renders empty rather than as "you forgot to boot", which is precisely
 *  the diagnosis-hostile failure SC-015 is about. */
export function ensureBuiltinMethod(): void {
  // Present AND usable, every part: the method with its pack root (without it
  // `templates` and a phase's instructions resolve nowhere, so "registered"
  // would be true while every path into the pack found nothing), its flavors,
  // its upstream source and its agents. Anything may register spec-kit — a
  // test, a fixture — and only the built-in pack knows where it lives, so
  // repairing a partial registration is its job. Idempotent.
  registerBuiltinPackParts();
}

/** Thrown when a store names a method that is not installed. NEVER silently
 *  fall back to spec-kit here: a store authored under OpenSpec, reinterpreted
 *  through spec-kit's rules, renders confident and wrong (FR-016 / T026). */
/** Where a resolved method id came from. The error below is useless without it:
 *  "Store X is bound to method Y" sends someone to X's manifest, and when the id
 *  actually came from the global default or a project, it is not there. */
export type BindingSource = "project" | "store" | "global default";

export class MethodNotInstalledError extends Error {
  constructor(
    readonly methodId: string,
    readonly storeId: string,
    readonly source: BindingSource = "store",
  ) {
    super(
      source === "store"
        ? `Store "${storeId}" is bound to method "${methodId}", which is not installed.`
        : `Store "${storeId}" resolves to method "${methodId}" via the ${source}, which is not installed. ` +
          `The binding is NOT in this store's manifest — look at the ${source}.`,
    );
  }
}

export interface MethodBinding {
  /** Explicit binding from the store manifest, if any. */
  store?: string;
  /** Explicit binding from a project manifest, if any. */
  project?: string;
  /** The user's global default, if set. */
  globalDefault?: string;
}

/** Resolve a binding to a descriptor. Pure — the caller supplies the manifest
 *  values, so this is testable without a store and has no I/O of its own. */
/** The method providing a workflow name, or undefined if none does.
 *
 *  Kept separate and non-throwing so `resolveMethod` still raises its own
 *  MethodNotInstalledError — which names the BINDING SOURCE, and is the message
 *  someone actually needs when a store will not open. */
function resolveWorkflowMethod(id: string): MethodDescriptor | undefined {
  try {
    return resolveWorkflow(id).method;
  } catch (err) {
    // Unknown or ambiguous — the caller's MethodNotInstalledError says so with
    // the binding source attached, which is more use than either of ours.
    // Anything else is a real failure.
    if (err instanceof WorkflowNotFoundError || err instanceof WorkflowAmbiguousError) return undefined;
    throw err;
  }
}

export function resolveMethod(binding: MethodBinding, storeId: string, kind?: StoreKind): MethodDescriptor {
  ensureBuiltinMethod();
  // The system store binds nowhere (StoreKind): BOS's own specs are spec-kit's
  // whatever a project, the store or the user's default says (D7) — making BMAD
  // the default used to turn them into BMAD.
  const id = kind === "system" ? DEFAULT_METHOD_ID : (binding.project ?? binding.store ?? binding.globalDefault ?? DEFAULT_METHOD_ID);
  const source: BindingSource =
    binding.project ? "project" : binding.store ? "store" : "global default";
  // A binding may name a METHOD (`bmad`) or a WORKFLOW — bare (`enterprise`) or
  // qualified (`bmad:enterprise`). `getMethod` alone only ever knew the first,
  // so a store bound to a qualified workflow resolved as "method not installed"
  // and rendered EMPTY, naming a pack that was installed the whole time.
  //
  // resolveWorkflow handles all three forms, and tries a bare method id first,
  // so this stays exact for every binding that already worked.
  const named = getMethod(id);
  if (named) return flavorFor(named, kind) ?? named;
  const descriptor = resolveWorkflowMethod(id);
  if (!descriptor) throw new MethodNotInstalledError(id, storeId, source);
  return descriptor;
}

/** A binding NAME, resolved for a home that does not exist yet — a repository
 *  being registered, an app being created — as `resolveMethod` resolves one
 *  that does: built-in pack registered, a bare method id meaning its flavor for
 *  that kind of home. `binding` is what to record: a bare method id stays
 *  bare, so the home keeps resolving by where it is; a workflow stays
 *  qualified. `resolveWorkflow` alone is the pure registry lookup, and three
 *  callers used it on a module instance where nothing was registered yet. */
export function resolveBinding(name: string, kind?: StoreKind): { method: MethodDescriptor; binding: string } {
  ensureBuiltinMethod();
  const named = getMethod(name.trim());
  if (named) return { method: flavorFor(named, kind) ?? named, binding: named.id };
  const wf = resolveWorkflow(name);
  return { method: wf.method, binding: wf.qualified };
}

/** The flavor a bare method id means in this kind of home (090): the
 *  descriptor that is `flavor.of` the method with the kind in its `defaultFor`
 *  — spec-kit's BOS flavor in BOS's stores and apps, vanilla in a registered
 *  repository. Only for a BARE METHOD id: a workflow named in full
 *  (`spec-kit:spec-kit`) or a flavor's own id is taken as written, which is
 *  how a project chooses the other one. */
export function flavorFor(method: MethodDescriptor, kind: StoreKind | undefined): MethodDescriptor | undefined {
  if (!kind) return undefined;
  return listMethods().find((m) => m.flavor?.of === method.id && m.flavor.defaultFor.includes(kind));
}
