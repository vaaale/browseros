// 045 T005 — the method registry (FR-003a).
//
// A process-wide table of available methods. Packs register at install and
// unregister at uninstall (T024); the built-in spec-kit descriptor registers at
// boot (T006a). Deliberately not `server-only`: the registry itself is plain
// data, and keeping it importable from a test without the server graph is
// worth more than a marker import.

import path from "path";
import { METHOD_SCHEMA_VERSION, type MethodDescriptor } from "./types";
import { descriptorPathProblems } from "./validate";

const methods = new Map<string, MethodDescriptor>();

/** Absolute path to the directory a method's files live in (templates, agents,
 *  skills). Recorded at registration because the descriptor's own `templates`
 *  / `agentsDir` are pack-RELATIVE — the same descriptor has to work whether it
 *  is read from BOS's tree or from an installed item, and only the registrar
 *  knows which. */
const packRoots = new Map<string, string>();

export function methodPackRoot(id: string): string | undefined {
  return packRoots.get(id);
}

/** Which pack's RELEASES (074) a method reads its upstream content from: its
 *  own id, or — for a user's fork — the pack it was forked from. */
const releasePacks = new Map<string, string>();

export function methodReleasePack(id: string): string {
  return releasePacks.get(id) ?? id;
}

export class MethodSchemaError extends Error {}

/** WHO registered a method (S2): BOS's own built-in pack (and its flavors), one
 *  installed item (`item:<itemId>`), or the user's own workflows (`user`).
 *  `unattributed` is what a caller that names no origin gets — a test fixture;
 *  every product registrar names its own. */
export type MethodOrigin = "builtin" | "user" | `item:${string}` | "unattributed";

const origins = new Map<string, MethodOrigin>();

/** Who registered `id`, or undefined when nothing is registered under it. */
export function methodOrigin(id: string): MethodOrigin | undefined {
  return methods.has(id) ? origins.get(id) : undefined;
}

function describeOrigin(o: MethodOrigin): string {
  if (o === "builtin") return "BOS's built-in method pack";
  if (o === "user") return "one of your own workflows";
  if (o === "unattributed") return "another registration";
  return `the installed item "${o.slice("item:".length)}"`;
}

/** One rule for every id (S2): an id registered by one source is REFUSED to
 *  every other, naming both — never overwritten. Before it, `registerMethod`
 *  replaced whatever held the id, and the installed-packs boot step runs after
 *  the built-in one: a method-only item (no code, so no consent) declaring
 *  `"id": "spec-kit"` replaced the system store's method. The same source
 *  re-registering is an upgrade or an edit, and allowed. BOS's own built-in
 *  pack may always take its ids back: it is the one source that is not data. */
function assertSameOrigin(id: string, origin: MethodOrigin): void {
  const held = methodOrigin(id);
  if (held === undefined || held === origin || origin === "builtin") return;
  throw new MethodSchemaError(
    `Method "${id}" is already registered by ${describeOrigin(held)}; ${describeOrigin(origin)} cannot register a method under that id.` +
      (held === "builtin" ? ` "${id}" is reserved for BOS.` : " Give it an id of its own."),
  );
}

/** Where this method keeps specs inside a user's repository (050 FR-003).
 *
 *  Checked at REGISTRATION, which is the only moment a marketplace pack's
 *  descriptor is read by code that can refuse it. The alternative — and what
 *  happened — is that an omission costs nothing here and produces silence far
 *  away: `detectMethod` skips a pack with no storeRoot, so a repository already
 *  laid out for that framework is never offered it, and registering with the
 *  pack anyway drops the spec store at the repo root.
 *
 *  `"."` is the repo root, said out loud. Refusing absence while accepting an
 *  explicit root is the whole point: "I write beside the code" and "I forgot to
 *  say" are different claims and must not share a spelling. */
function assertStoreRoot(descriptor: MethodDescriptor): void {
  const root = descriptor.storeRoot;
  if (typeof root !== "string" || !root.trim()) {
    throw new MethodSchemaError(
      `Method "${descriptor.id}" does not declare storeRoot — where its specs live inside a repository. ` +
        `Use a path relative to the repo root (e.g. "specs", "openspec", "docs"), or "." if this method writes at the repo root.`,
    );
  }
  if (root !== "." && (path.isAbsolute(root) || root.split(/[\\/]/).includes(".."))) {
    throw new MethodSchemaError(
      `Method "${descriptor.id}" declares storeRoot "${root}", which escapes the repository. ` +
        `It must be a relative path inside the repo, or "." for the repo root.`,
    );
  }
}

/** A bare method id resolves to the flavor whose `defaultFor` holds the home's
 *  kind (090). Two flavors of one method claiming one kind would leave that
 *  decided by registration order — the "which one did I get" no one can
 *  inspect that workflow resolution refuses too (049 FR-004). Refused here,
 *  naming both, where the cause is. */
function assertOneFlavorPerKind(descriptor: MethodDescriptor): void {
  const f = descriptor.flavor;
  if (!f) return;
  for (const other of methods.values()) {
    if (other.id === descriptor.id || other.flavor?.of !== f.of) continue;
    const shared = f.defaultFor.filter((k) => other.flavor!.defaultFor.includes(k));
    if (shared.length) {
      throw new MethodSchemaError(
        `Method "${descriptor.id}" and "${other.id}" are both flavors of "${f.of}" for ${shared.join(", ")}: ` +
          `which one "${f.of}" means there would depend on registration order. Give each kind of home one flavor.`,
      );
    }
  }
}

/** Register a method — replacing one with the same id only when the SAME
 *  source registers it again (a pack upgrade, a fork's edit); refused, naming
 *  both, when another source holds it (`assertSameOrigin`, S2).
 *
 *  `builtin` is set HERE, from `origin`, and never read from the descriptor: a
 *  pack's `"builtin": true` is its own claim, and uninstall's built-in guard and
 *  every "built in" label trust this field.
 *
 *  REFUSES an unsupported `schemaVersion`, naming both versions. Never
 *  defaults a missing or unrecognised field and continues: a descriptor from a
 *  future schema would otherwise register with fields BOS cannot interpret,
 *  and the first visible symptom is a store that renders empty with no
 *  explanation (SC-015). Failing at registration puts the error where the
 *  cause is. */
export function registerMethod(descriptor: MethodDescriptor, packRoot?: string, releasePack?: string, origin: MethodOrigin = "unattributed"): void {
  if (descriptor.schemaVersion !== METHOD_SCHEMA_VERSION) {
    throw new MethodSchemaError(
      `Method "${descriptor.id}" declares schemaVersion ${descriptor.schemaVersion}, but this BOS supports ${METHOD_SCHEMA_VERSION}. ` +
        (descriptor.schemaVersion > METHOD_SCHEMA_VERSION
          ? "The pack is newer than BOS — update BOS."
          : "The pack is older than BOS — update the pack."),
    );
  }
  if (!descriptor.id) throw new MethodSchemaError("Method descriptor has no id.");
  // ABSENT and EMPTY are the same failure to a pack author and must report as
  // one. Reading `.length` off an absent key threw a bare "Cannot read
  // properties of undefined", naming neither the pack nor the missing key —
  // the opposite of FR-016's "refuse, naming the mismatch".
  if (!descriptor.phases?.length) throw new MethodSchemaError(`Method "${descriptor.id}" declares no phases.`);
  if (!descriptor.sections?.length) throw new MethodSchemaError(`Method "${descriptor.id}" declares no sections.`);
  assertStoreRoot(descriptor);
  // Every id and path the descriptor declares stays inside its root — the one
  // rule (validate.ts), applied HERE because every descriptor passes here: the
  // built-in pack and its flavors, every installed pack, every fork (S1).
  const unsafe = descriptorPathProblems(descriptor);
  if (unsafe.length) {
    throw new MethodSchemaError(`Method "${descriptor.id}" declares paths outside its roots: ${unsafe.map((p) => p.message).join(" ")}`);
  }
  assertSameOrigin(descriptor.id, origin);
  assertOneFlavorPerKind(descriptor);
  methods.set(descriptor.id, withBuiltinFrom(descriptor, origin));
  origins.set(descriptor.id, origin);
  if (packRoot) packRoots.set(descriptor.id, packRoot);
  if (releasePack && releasePack !== descriptor.id) releasePacks.set(descriptor.id, releasePack);
  else releasePacks.delete(descriptor.id);
}

/** `d` with `builtin` exactly as `origin` says — copied only when that differs
 *  from what it declares, so an unchanged descriptor stays the same object. */
function withBuiltinFrom(d: MethodDescriptor, origin: MethodOrigin): MethodDescriptor {
  if (origin === "builtin") return d.builtin === true ? d : { ...d, builtin: true };
  if (d.builtin === undefined) return d;
  const copy = { ...d };
  delete copy.builtin;
  return copy;
}

/** Remove a method. Returns whether one was registered — an uninstall that
 *  no-ops because nothing was registered is a different bug from one that
 *  already ran (same reasoning as unregisterMount). */
export function unregisterMethod(id: string): boolean {
  origins.delete(id);
  packRoots.delete(id);
  releasePacks.delete(id);
  return methods.delete(id);
}

export function getMethod(id: string): MethodDescriptor | undefined {
  return methods.get(id);
}

export function listMethods(): MethodDescriptor[] {
  return [...methods.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Test-only: drop everything. Not exported through an index — tests import it
 *  by path so it cannot be reached accidentally from product code. */
export function __resetMethodsForTest(): void {
  methods.clear();
  origins.clear();
  packRoots.clear();
  releasePacks.clear();
}
