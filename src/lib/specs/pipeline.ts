import "server-only";
import * as specfs from "@/lib/dev/spec-fs";
import { UnknownSpecStore, MarketplaceNotCoupled } from "@/lib/dev/spec-fs";
import { getBranchScope } from "@/lib/specs/branch-scope";
import { ITEM_STORE_PREFIX } from "@/lib/specs/item-stores";
import { logger } from "@/lib/logging/server-logger";
import { bindingOf, listStores, STORE_MANIFEST, type SpecStore } from "@/lib/specs/stores";
import { parseJson } from "@/os/json-file";
import { listDraftBranches, draftChangedFiles, listBranchDirFiles, listAllBranchFiles, isAbsentAtRef } from "@/lib/specs/store-git";
import { orAbsent } from "@/os/path-exists";
import { listProjects, type Project } from "@/lib/specs/projects";
import { ensureStoresOnce } from "@/lib/specs/seed";
import { MethodSchemaError } from "@/lib/specs/method/registry";

const COMPONENT = "specs.pipeline";
/** Depth bound for the item spec-tree walk (see itemStoreChildren). */
const MAX_ITEM_SPEC_DEPTH = 4;
import {
  type Artifact,
  type PipelinePhase,
  type Specification,
  type SpecTreeNode,
  type UnitPhaseGraph,
} from "./types";
import { workflowGraph } from "./method/graph";
import { appTargetMismatch, appTargetOf, type AppTargetPlace } from "./app-target";
import { parseTasks } from "./tasks";
import { isLeafAt, leafDirsFromPaths, leafMarkerFor, sectionFor } from "./leaf";
import { bindingScopeOf, projectsAre, honoursProjectBinding, kindOf } from "./store-kind";
import { evaluatePhases, globMatches, type EvalUnit } from "./method/evaluate";
import { resolveMethod } from "./method/resolve";
import { isOneSpecPerItem, toMethodSummary, type MethodDescriptor, type MethodSummary, type SectionSpec, type StoreRoot } from "./method/types";

export { parseTasks };

// Post-018 specs live in external stores (one git repo per store) under
// BOS_SPECS_ROOT. Paths here are STORE-PREFIXED: `<storeId>/<featureId>/...`.
// The constitution is content of the system store.
//
// Project layer (033): a directory-scanned store's top level now holds Projects
// (project.json-bearing dirs), not features directly. Below a project, arbitrary
// plain sub-folders may nest to any depth for organization; a directory is a
// "feature leaf" iff it directly contains spec.md — that's the only rule used to
// find features, not a fixed depth. `featureId` throughout this file is really
// "the path from the store root to the feature leaf" (e.g. "bos/003-foo" or
// "bos/agent-loop/003-foo"), so numbering is unique per project, not per store —
// never key anything on a bare NNN-slug alone. Item-owned stores (item-stores.ts)
// have no Projects and are untouched by any of this (buildItemSpecification below).

/** An artifact's text, or `fallback` when the store has no such file — the
 *  one expected "no". A file that exists but cannot be read is an error. */
async function readOr(p: string, fallback = "", ctx?: specfs.SpecCtx): Promise<string> {
  return (await orAbsent(specfs.readFile(p, ctx))) ?? fallback;
}

/** The same, read at a draft branch: "" when the branch has no such file. */
async function readAtOr(p: string, branch: string): Promise<string> {
  try {
    return await specfs.readFileAt(p, branch);
  } catch (err) {
    if (isAbsentAtRef(err)) return "";
    throw err;
  }
}

/** Each of a store's draft branches, handed to `read`. One git cannot read is
 *  left out of the listing WITH its cause logged — contained, so one broken
 *  branch does not blank every store, and never read as a branch that changed
 *  nothing (the `.catch(() => [])`s this replaces). */
async function eachDraftBranch(store: SpecStore, read: (branch: string) => Promise<void>): Promise<void> {
  for (const branch of await listDraftBranches(store.root)) {
    try {
      await read(branch);
    } catch (err) {
      logger().error(COMPONENT, "a draft branch could not be read; it is left out of the listing", err, { storeId: store.id, branch });
    }
  }
}

function titleFromSpec(specBody: string, fallback: string): string {
  const h1 = specBody.match(/^#\s+(.*)$/m);
  if (!h1) return fallback;
  return h1[1].replace(/^Feature Specification:\s*/i, "").trim() || fallback;
}

/** The store that owns system-level artifacts (the constitution). */
async function systemStoreId(): Promise<string | undefined> {
  const stores = await listStores();
  return (stores.find((s) => s.owner === "system") ?? stores[0])?.id;
}

/** Per-request cache for STORE-scoped reads (the constitution).
 *
 *  Both are read once per feature by the rule evaluator, and a request lists
 *  every feature in every store — 132 of them on a real deployment. The old
 *  code memoized the constitution in a single module global (`constitutionReady`)
 *  reset per request; this is the same lifetime, generalized to any store-scoped
 *  path, because the descriptor can name others. */
let storeReadCache = new Map<string, Promise<string>>();
const methodCache = new Map<string, Promise<MethodDescriptor>>();

/** Both caches last ONE call into this module, no longer.
 *
 *  `methodCache` memoises a store's descriptor so listing 143 features resolves
 *  it once instead of 143 times. But it is a module global, and a module global
 *  in a long-lived server outlives the binding it caches: change a store's
 *  method and every entry point that does not clear this keeps serving the OLD
 *  descriptor until something else happens to clear it.
 *
 *  That is not hypothetical. `nextFeatureId` and `specTree` did not clear it, so
 *  a store rebound from a `numbering: "none"` method kept allocating unnumbered
 *  ids — and the same staleness surfaced in the suite as a test that failed only
 *  when it shared a worker with one that bound a different method.
 *
 *  EVERY public entry point must call this first. A new one that forgets
 *  reintroduces exactly this bug, silently. */
function resetStoreReadCache(): void {
  storeReadCache = new Map();
  methodCache.clear();
}

/** Resolve a descriptor's StoreRoot list to concrete store ids, then read and
 *  concatenate. `system` is whichever store owns system artifacts; `user` is
 *  the literal `user-specs` (spec-kit's converge reads it for features in every
 *  store — FR-006a's explicit exception, declared in the descriptor). */
async function readStoreScoped(rel: string, roots: StoreRoot[], ownStoreId: string): Promise<string> {
  const key = `${ownStoreId}|${roots.join(",")}|${rel}`;
  const hit = storeReadCache.get(key);
  if (hit) return hit;
  const run = (async () => {
    const ids: string[] = [];
    for (const root of roots) {
      if (root === "own") ids.push(ownStoreId);
      else if (root === "user") ids.push("user-specs");
      else {
        const sid = await systemStoreId();
        if (sid) ids.push(sid);
      }
    }
    const bodies = await Promise.all([...new Set(ids)].map((id) => readOr(`${id}/${rel}`)));
    return bodies.join("");
  })();
  storeReadCache.set(key, run);
  return run;
}

/** Resolve the phases for one unit through the active descriptor's rules.
 *
 *  Replaces derivePhases' if/else ladder (was pipeline.ts:106-124). Every
 *  branch of that ladder now lives in spec-kit.ts as an ordered clause list;
 *  tests/specs/method-parity.test.ts is what asserts the translation is
 *  faithful, and it was captured BEFORE this edit for exactly that reason. */
/** Every file under a store-prefixed directory, as paths RELATIVE to it,
 *  including nested ones.
 *
 *  `set`/`count` predicates exist for artifacts whose cardinality is unknown
 *  when the descriptor is written — BMAD's sharded stories (`stories/*.md`),
 *  OpenSpec's delta specs (`specs/**` + `/*.md`). Those files are NESTED inside
 *  a unit, so the unit's top-level artifact listing can never match them. */
async function listFilesUnder(prefix: string, rel = "", ctx?: specfs.SpecCtx): Promise<string[]> {
  const entries = await specfs.listDir(rel ? `${prefix}/${rel}` : prefix, ctx);
  const out: string[] = [];
  for (const e of entries) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.type === "dir") out.push(...(await listFilesUnder(prefix, next, ctx)));
    else out.push(next);
  }
  return out;
}

/** A unit's phases, and the descriptor they were evaluated with — the unit's
 *  OWN (085), which is what its state names and graph must come from too. */
interface UnitEvaluation {
  phases: PipelinePhase[];
  descriptor: MethodDescriptor;
}

async function derivePhases(
  descriptor: MethodDescriptor,
  storeId: string,
  featurePath: string,
  featureId: string,
  artifactNames: Set<string>,
  branch?: string,
  /** Every file in the unit, nested ones included, relative to the unit. */
  unitFiles?: string[],
  /** Read through a LIVE branch (an item store's coupled worktree), unlike
   *  `branch`, a draft read with `git show`. An item that exists only on the
   *  branch has no base copy: read from base, its phases came out of reads
   *  that all failed — and were taken for empty files. */
  ctx?: specfs.SpecCtx,
): Promise<UnitEvaluation> {
  // Draft-branch content (020) is read at the branch, not base — a spec being
  // actively written on a feature branch has no base copy to fall back to.
  const readUnit = (rel: string) =>
    branch ? readAtOr(`${featurePath}/${rel}`, branch) : readOr(`${featurePath}/${rel}`, "", ctx);

  // A unit in a TERMINAL section is finished by definition, so the DAG must not
  // be evaluated against it — an archived OpenSpec change would otherwise report
  // "tasks: available" for work completed months ago, inviting someone to edit
  // frozen history believing it is open work (047 FR-006b). `terminal` was
  // declared in the descriptor from the start and read by nothing; this is where
  // it becomes real.
  const section = sectionFor(descriptor, featureId);
  if (section.terminal) {
    return { phases: descriptor.phases.map((phase) => ({ id: phase.id, label: phase.label, state: "na" as const })), descriptor };
  }

  const own = await unitDescriptor(descriptor, storeId, readUnit, ctx?.branch);
  const unit: EvalUnit = {
    unitId: featureId,
    // Every file directly in the unit, as `exists` means — not just its `.md`
    // artifacts: a mockup.html was otherwise never seen (091).
    names: unitFiles ? unitFiles.filter((f) => !f.includes("/")) : [...artifactNames],
    readUnit,
    readStore: (rel, roots) => readStoreScoped(rel, roots, storeId),
    // Without this, `set`/`count` fall back to matching the unit's TOP-LEVEL
    // artifact names — which nested paths like `stories/003-login.md` can never
    // match, so every glob predicate silently evaluates to "no files". The
    // predicate's own unit tests supplied a globber of their own and so could
    // not see it: they exercised the evaluator, not the pipeline that feeds it.
    glob: async (pattern, scope) => {
      const files = scope === "store" ? await listFilesUnder(storeId, "", ctx) : (unitFiles ?? [...artifactNames]);
      return files.filter((f) => globMatches(pattern, f));
    },
  };
  return { phases: await evaluatePhases(own, unit), descriptor: own };
}

/** A unit's own workflow, where its method keeps one per unit (085): an
 *  OpenSpec change evaluates by the schema in its `.openspec.yaml`. */
async function unitDescriptor(
  descriptor: MethodDescriptor,
  storeId: string,
  readUnit: (rel: string) => Promise<string>,
  branch?: string,
): Promise<MethodDescriptor> {
  const { getMethod, methodReleasePack } = await import("./method/registry");
  const { methodSource } = await import("./method/sources");
  if (!methodSource(methodReleasePack(descriptor.id))?.descriptorFor) return descriptor;
  const { descriptorForHome } = await import("./method/home-descriptor");
  return descriptorForHome(getMethod(descriptor.id) ?? descriptor, { store: storeId }, branch, {
    read: async (rel) => (await readUnit(rel)) || undefined,
  });
}

/** Refuse a user edit to content its method declares FROZEN (047 FR-009).
 *
 *  `terminal` already stops BOS evaluating the phase DAG against archived units.
 *  That is a display concern; this is the correctness one. An archived OpenSpec
 *  change is the record of what was decided — editing it rewrites history that
 *  other specs were merged from, and nothing would report it.
 *
 *  Enforced INSIDE spec-fs — both implementations, every write (081 D2). It
 *  used to sit at five user-facing call sites, and `app_spec_edit`,
 *  `app_spec_patch` and the VFS's `/Specs` file tools were not among them, so
 *  the archive was read-only only through some doors. The two reasons it was
 *  kept out of spec-fs are gone: seeding never writes a terminal path, and the
 *  archive move is OpenSpec's own (its archive skill `mv`s a change in from a
 *  `run_command` shell, outside spec-fs — Alex's Q4, "align with how OpenSpec
 *  works").
 *
 *  Throws rather than returning a boolean: every caller here is a mutation, and
 *  a guard whose result can be ignored is not a guard. */
export async function assertEditablePath(fullPath: string, branch?: string): Promise<void> {
  // A public entry point, so it resets — see resetStoreReadCache. I added this
  // function three commits after writing that invariant and still forgot it,
  // which is the point: the rule is unenforceable by types, so the only thing
  // standing between it and a stale descriptor is someone reading the comment.
  resetStoreReadCache();
  const safe = fullPath.replace(/[^a-zA-Z0-9._/-]/g, "");
  const [storeId, ...rest] = safe.split("/");
  if (!storeId || rest.length === 0) return;
  const descriptor = await methodForOrNull(storeId, undefined, branch);
  if (!descriptor) return; // an unresolvable method is FR-016's error, not this one
  const section = sectionFor(descriptor, rest.join("/"));
  if (!section.terminal) return;
  const what = section.terminalLabel ?? "Archived";
  throw new Error(
    `"${fullPath}" is in the ${what.toLowerCase()} section "${section.rel}" and is read-only. ` +
      `${descriptor.label} treats it as a finished record; change the active work instead, or move it out with that framework's own tooling.`,
  );
}

/** THE way to ask what method governs a store, or a project within it.
 *
 *  Every caller outside this module uses this. `resolveMethod` is the pure
 *  chain primitive underneath, and it takes a binding the CALLER assembles —
 *  which is how three call sites came to assemble it differently: one omitted
 *  the global default, one omitted the project, and none read `workflow`. Each
 *  was individually reasonable, and together they meant BOS resolved a
 *  different method depending on which code path you arrived through.
 *
 *  If you are reaching for `resolveMethod` outside this file, you want this. */
export async function methodForStore(storeId: string, projectId?: string, branch?: string): Promise<MethodDescriptor> {
  resetStoreReadCache(); // public entry point — see resetStoreReadCache
  return methodFor(storeId, projectId, branch);
}

/** The method a thing that does not exist YET would get — a new item, before
 *  there is a store to resolve against. The global default and nothing else,
 *  because there is no store or project binding to consult. */
export async function defaultMethod(): Promise<MethodDescriptor> {
  resetStoreReadCache();
  // An item's kind of home, so a bare method id resolves to its flavor there (090).
  return resolveMethod({ globalDefault: await globalDefaultMethod() }, "a new item", "item");
}

/** The descriptor for a store, or `undefined` when it cannot be resolved.
 *
 *  FR-016 says a store bound to an uninstalled method must render "method not
 *  installed" rather than silently falling back to spec-kit. It does NOT say
 *  that store should take down every OTHER store with it — but that is what a
 *  throw here does, because /api/specs resolves the whole tree in one
 *  Promise.all: one unresolvable binding blanks the entire Build Studio
 *  sidebar, including stores that resolve perfectly well. That failure is
 *  indistinguishable from "my specs are gone".
 *
 *  So: contained per store, logged loudly, and surfaced on the group node. */
async function methodForOrNull(storeId: string, projectId?: string, branch?: string): Promise<MethodDescriptor | undefined> {
  try {
    return await methodFor(storeId, projectId, branch);
  } catch (err) {
    logger().error(COMPONENT, "method resolution failed for store", undefined, {
      storeId,
      error: (err as Error).message,
    });
    return undefined;
  }
}

/** The active descriptor, projected for the client (FR-014 / T028).
 *
 *  Stage A has one method, so "active" is unambiguous. Stage B binds per
 *  store; the summary then describes whichever store the client is looking at.
 *  Returned from GET /api/specs so the client never re-derives phase metadata
 *  — it has no phase vocabulary of its own any more (FR-007). */
export async function activeMethodSummary(): Promise<MethodSummary | undefined> {
  // A public entry point — /api/specs calls it alongside specTree and
  // listSpecifications, both of which reset. This one did not, and produced
  // precisely the symptom resetStoreReadCache's own comment predicts: a test
  // that failed only when it shared a worker with one that had already resolved
  // `user-specs`, because the memoised descriptor outlived the binding. Two
  // runs in three.
  resetStoreReadCache();
  const d = await methodForOrNull("user-specs");
  return d ? toMethodSummary(d) : undefined;
}

/** The descriptor governing a store, or a Project within it (FR-008).
 *
 *  project.json `method` -> spec-store.json `method` -> the user's global
 *  default -> spec-kit. Absent everywhere ⇒ spec-kit, which is what keeps
 *  every existing store behaving exactly as before.
 *
 *  Memoized per request alongside the store-read cache: listSpecifications
 *  resolves this once per store and once per Project, and the global default
 *  is a config read. */
/** A directory-scanned store's record with the BINDING its manifest declares
 *  on `branch` — read through the branch, the same route its writes take
 *  (038 FR-015). Store discovery reads base's manifest, so a binding written
 *  on the branch (set-method, a bind-time runtime install right after it)
 *  resolved as base's, which is no binding at all until promote. Item stores
 *  come from their branch's own discovery already. */
async function withBranchBinding(store: SpecStore, branch: string): Promise<SpecStore> {
  if (store.owner === "item") return store;
  const raw = await orAbsent(specfs.readFile(`${store.id}/${STORE_MANIFEST}`, { branch }));
  if (raw === undefined) return store;
  const m = parseJson(raw, `${store.id}/${STORE_MANIFEST} on ${branch}`) as { workflow?: unknown; method?: unknown };
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const { workflow: _w, method: _m, ...rest } = store;
  void _w;
  void _m;
  return { ...rest, ...(str(m.workflow) ? { workflow: str(m.workflow) } : {}), ...(str(m.method) ? { method: str(m.method) } : {}) };
}

async function methodFor(storeId: string, projectId?: string, branch?: string): Promise<MethodDescriptor> {
  // `branch` is part of the key: the binding is read from the STORE RECORD, and
  // an item created on a branch has no base record at all — resolving it
  // without the branch found no store, therefore no binding, therefore the
  // global default. An app created under BMAD reported spec-kit for exactly
  // this reason, one lookup after the binding was correctly written.
  const key = `${storeId}/${projectId ?? ""}/${branch ?? ""}`;
  const hit = methodCache.get(key);
  if (hit) return hit;
  const run = (async () => {
    // A store may be bound to an installed pack; make sure this module instance
    // knows about it before resolving, or the binding reads as "not installed".
    const { ensureInstalledMethodPacks } = await import("./method/install");
    // NOT swallowed. If registration fails, every binding to an installed pack
    // resolves as "not installed" — and the only symptom was that downstream
    // message, which names the pack but not the reason it is missing. Log the
    // real cause here; resolution still continues so one bad pack cannot make
    // every store unreadable (FR-016's containment).
    await ensureInstalledMethodPacks().catch((err) => {
      logger().error(COMPONENT, "registering installed method packs failed", undefined, {
        storeId,
        error: (err as Error).message,
      });
    });
    const listed = (await listStores(branch)).find((s) => s.id === storeId);
    const store = listed && branch ? await withBranchBinding(listed, branch) : listed;
    const project = projectId ? (await listProjects(storeId, branch ? { branch } : undefined)).find((p) => p.id === projectId) : undefined;

    // 049 FR-011b: a per-PROJECT binding in a store that binds at STORE level
    // is not honoured. REPORT it — silently honouring it would make one folder
    // disagree with the store it lives in, and silently dropping it leaves the
    // user with a binding they can neither see nor act on. Both are how the
    // picker came to be offered where it could never take effect.
    const projectBinding = bindingOf(project);
    const honoured = store ? honoursProjectBinding(store) : true;
    if (projectBinding && !honoured) {
      logger().warn(COMPONENT, "per-project binding ignored: this store binds at store level", {
        storeId,
        projectId,
        binding: projectBinding,
        scope: store ? bindingScopeOf(store) : "unknown",
      });
    }

    const resolved = resolveMethod(
      {
        // `workflow` supersedes `method` at every level (049 FR-009). Reading
        // only `method` here meant a store bound BY WORKFLOW resolved as if it
        // were unbound — the field was written and never consulted.
        store: bindingOf(store),
        project: honoured ? projectBinding : undefined,
        globalDefault: await globalDefaultMethod(),
      },
      storeId,
      // Where the work lands picks a method's flavor (090), and the system
      // store binds nowhere (D7).
      store ? kindOf(store) : undefined,
    );
    // The method's workflow as this home's own files shape it (084).
    if (!store) return resolved;
    const { descriptorForHome } = await import("./method/home-descriptor");
    return descriptorForHome(resolved, { store: storeId, ...(projectId ? { project: projectId } : {}) }, branch);
  })();
  methodCache.set(key, run);
  return run;
}

/** The user's global default method. Read through the config registry so the
 *  Settings tab and this resolution can never disagree. A failure here falls
 *  back to spec-kit rather than throwing: an unreadable config must not make
 *  every store unrenderable. */
async function globalDefaultMethod(): Promise<string | undefined> {
  try {
    const { readNamespace } = await import("@/lib/config/store");
    const s = await readNamespace("build-studio");
    const v = s.defaultMethod;
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  } catch (err) {
    // Continuing is deliberate — an unreadable config must not make every store
    // unrenderable — but NOT silent. This value is the last link in the binding
    // chain, so losing it silently means every unbound store resolves to
    // spec-kit and looks like it was never bound.
    //
    // It became the only place this is handled when four hand-assembled chains
    // collapsed into one: the caller that used to log this no longer has its
    // own catch, so the shared path has to carry it.
    logger().warn(COMPONENT, "could not read the default method; falling back to spec-kit", {
      error: (err as Error).message,
    });
    return undefined;
  }
}

/** `opts.branch` + `opts.files` (store-prefixed paths, from listBranchDirFiles)
 *  build a Specification purely from a draft `bos/*` branch — used when the
 *  feature doesn't exist on base at all yet (020). Omit both for the normal
 *  base-store case. */
/** Resolve one unit's phases under an ARBITRARY descriptor (051 T025).
 *
 *  Exported as a SEAM, not as a convenience. Answering "what would this gate
 *  block?" means evaluating the same unit twice, once under each descriptor, and
 *  the alternative was for the caller to assemble its own `EvalUnit` — a second
 *  implementation of how the evaluator is fed. That is the divergence this
 *  subsystem keeps producing: `glob` was optional here for exactly that reason
 *  and every caller that omitted it silently matched nothing.
 *
 *  So there is one place that knows how to feed the evaluator, and callers pass
 *  the descriptor they want it fed with. */
export async function evaluateUnitWith(
  descriptor: MethodDescriptor,
  storeId: string,
  featureId: string,
): Promise<PipelinePhase[]> {
  const featurePath = `${storeId}/${featureId}`;
  const artifactNames = new Set(
    (await specfs.listDir(featurePath))
      .filter((e) => e.type === "file" && e.name.endsWith(".md"))
      .map((e) => e.name),
  );
  return (await derivePhases(descriptor, storeId, featurePath, featureId, artifactNames, undefined, await listFilesUnder(featurePath))).phases;
}

async function buildSpecification(
  storeId: string,
  id: string,
  opts?: {
    branch?: string;
    files?: string[];
    /** Read through a LIVE branch — an item's unit (087), unlike `branch`, a
     *  draft read with `git show`. */
    ctx?: specfs.SpecCtx;
  },
): Promise<Specification> {
  const ctx = opts?.ctx;
  const descriptor = await methodFor(storeId, undefined, ctx?.branch);
  const featurePath = `${storeId}/${id}`;
  const branch = opts?.branch;
  const artifacts: Artifact[] = branch
    ? (opts?.files ?? [])
        .filter((p) => p.endsWith(".md"))
        .map((p) => ({ name: p.split("/").pop() ?? p, path: p }))
    : (await specfs.listDir(featurePath, ctx))
        .filter((e) => e.type === "file" && e.name.endsWith(".md"))
        .map((e) => ({ name: e.name, path: e.path }));
  const artifactNames = new Set(artifacts.map((a) => a.name));

  // Nested files too — glob predicates match against these, not just the
  // top-level artifacts. On a draft branch the caller already has the full flat
  // list; strip the unit prefix rather than re-listing a tree that has no base
  // copy to walk.
  const unitFiles = branch
    ? (opts?.files ?? []).map((p) => (p.startsWith(`${featurePath}/`) ? p.slice(featurePath.length + 1) : p))
    : await listFilesUnder(featurePath, "", ctx);

  const read = (rel: string) => (branch ? readAtOr(`${featurePath}/${rel}`, branch) : readOr(`${featurePath}/${rel}`, "", ctx));
  // The unit's own section decides its marker: a unit in OpenSpec's `specs/`
  // tree is titled from spec.md, one in `changes/` from proposal.md. Using the
  // first section's marker everywhere left every change untitled.
  const primary = leafMarkerFor(descriptor, id);
  const specBody = artifactNames.has(primary) ? await read(primary) : "";
  const tasksBody = artifactNames.has("tasks.md") ? await read("tasks.md") : "";
  const tasks = parseTasks(tasksBody);

  return {
    id,
    store: storeId,
    title: titleFromSpec(specBody, id),
    path: featurePath,
    ...appTargetValue(specBody),
    artifacts: artifacts.sort(byArtifactOrder(descriptor)),
    ...(await unitPhases(descriptor, featurePath, new Set(unitFiles), () => derivePhases(descriptor, storeId, featurePath, id, artifactNames, branch, unitFiles, ctx))),
    taskProgress: tasks.length ? { done: tasks.filter((t) => t.done).length, total: tasks.length } : undefined,
    ...(branch ? { branch } : {}),
  };
}

/** A unit's phases, with its state names and graph from the descriptor they
 *  were evaluated with — or, when its own workflow cannot be resolved (085: an
 *  OpenSpec change naming a schema that does not exist), none, and why, with
 *  its store's state names and no graph. The unit is still listed; one bad
 *  change must not hide its store's others. */
async function unitPhases(
  storeDescriptor: MethodDescriptor,
  unitPath: string,
  unitFiles: ReadonlySet<string>,
  derive: () => Promise<UnitEvaluation>,
): Promise<Pick<Specification, "phases" | "phasesError" | "stateLabels" | "graph">> {
  try {
    const { phases, descriptor } = await derive();
    return { phases, stateLabels: descriptor.stateLabels, graph: unitPhaseGraph(descriptor, unitPath, unitFiles) };
  } catch (err) {
    if (!(err instanceof MethodSchemaError)) throw err;
    logger().warn(COMPONENT, "a unit's workflow could not be resolved", { error: err.message });
    return { phases: [], phasesError: err.message, stateLabels: storeDescriptor.stateLabels, graph: { edges: [], phases: {} } };
  }
}

/** What Build Studio's header draws (088): the workflow's edges, and per phase
 *  whether it is optional and the first unit-scoped file it writes that the
 *  unit holds. A glob (OpenSpec's delta specs) names no one file and a store-scoped
 *  artifact is not the unit's, so neither is offered to open. */
function unitPhaseGraph(descriptor: MethodDescriptor, unitPath: string, unitFiles: ReadonlySet<string>): UnitPhaseGraph {
  const phases: UnitPhaseGraph["phases"] = {};
  for (const phase of descriptor.phases) {
    const written = descriptor.artifacts.find((a) => a.generates === phase.id && (a.scope ?? "unit") === "unit" && unitFiles.has(a.id));
    phases[phase.id] = { optional: Boolean(phase.optional), ...(written ? { artifact: `${unitPath}/${written.id}` } : {}) };
  }
  const edges = workflowGraph(descriptor).edges.map(({ from, to, kind }) => ({ from, to, kind }));
  return { edges, phases };
}

/** Read through `branch`, and — the one recoverable case — through base when
 *  the branch does not couple the item's marketplace (see specTree's item
 *  branch for why that is not "empty"). */
async function onItemBranch<T>(branch: string | undefined, read: (ctx?: specfs.SpecCtx) => Promise<T>): Promise<T> {
  if (!branch) return read();
  try {
    return await read({ branch });
  } catch (err) {
    if (!(err instanceof MarketplaceNotCoupled)) throw err;
    return read();
  }
}

/** The units of an item whose method keeps its work in named sections (087:
 *  OpenSpec's `changes`, `specs`) — found in those sections, as in a registered
 *  repository, through the item's branch. */
async function sectionedItemSpecifications(store: SpecStore, descriptor: MethodDescriptor, branch?: string): Promise<Specification[]> {
  return onItemBranch(branch, async (ctx) => {
    const out: Specification[] = [];
    for (const { rel, section } of await discoveryRoots(store.id, descriptor)) {
      if (!(await specfs.exists(`${store.id}/${rel}`, ctx))) continue;
      for (const featurePath of await walkFeatureLeaves(store.id, rel, descriptor, section, ctx)) {
        out.push(await buildSpecification(store.id, featurePath, ctx ? { ctx } : undefined));
      }
    }
    return out;
  });
}

/** How an existing app's specs are read (092) — its data's to say, so an app
 *  that is not (yet) laid out as its method now lays out new ones still reads:
 *  - `sections`: its method keeps work in named sections (087, OpenSpec);
 *  - `one`: its spec folder directly holds the leaf marker — the folder is the
 *    spec (another method's app, a fork made before 092);
 *  - `features`: otherwise — upstream's project, numbered feature folders. */
export type ItemShape = "sections" | "one" | "features";

export async function itemShape(storeId: string, descriptor: MethodDescriptor, ctx?: specfs.SpecCtx): Promise<ItemShape> {
  if (!isOneSpecPerItem(descriptor)) return "sections";
  const names = (await specfs.listDir(storeId, ctx)).filter((e) => e.type === "file").map((e) => e.name);
  return names.includes(leafMarkerFor(descriptor)) ? "one" : "features";
}

/** The feature leaves of an app of features (092), store-relative — walked
 *  from each folder at its root, as a Project's are. */
async function itemFeatureLeaves(storeId: string, descriptor: MethodDescriptor, ctx?: specfs.SpecCtx): Promise<string[]> {
  const out: string[] = [];
  for (const e of await specfs.listDir(storeId, ctx)) {
    if (e.type === "dir") out.push(...(await walkFeatureLeaves(storeId, e.name, descriptor, undefined, ctx)));
  }
  return out;
}

/** The units of an app of features (092), each built as a Project's feature is,
 *  through the item's branch. */
async function featureItemSpecifications(store: SpecStore, descriptor: MethodDescriptor, branch?: string): Promise<Specification[]> {
  return onItemBranch(branch, async (ctx) => {
    const out: Specification[] = [];
    for (const featurePath of await itemFeatureLeaves(store.id, descriptor, ctx)) {
      out.push(await buildSpecification(store.id, featurePath, ctx ? { ctx } : undefined));
    }
    return out;
  });
}

/** A store's NAMED sections as tree nodes — only those that exist (a phantom
 *  folder for a section nobody has written to reads as content that failed to
 *  load), and a nested one only inside its parent. */
async function namedSectionNodes(storeId: string, descriptor: MethodDescriptor, ctx?: specfs.SpecCtx): Promise<SpecTreeNode[]> {
  const out: SpecTreeNode[] = [];
  for (const section of descriptor.sections) {
    if (!section.rel) continue;
    // A section nested inside another already renders within its parent's
    // node — pushing it here too would show every archived change twice.
    const nested = descriptor.sections.some((o) => o !== section && o.rel && section.rel.startsWith(`${o.rel}/`));
    if (nested) continue;
    if (!(await specfs.exists(`${storeId}/${section.rel}`, ctx))) continue;
    out.push(await buildFolderNode(storeId, section.rel, section.rel, descriptor, ctx));
  }
  return out;
}

/** An item-owned store (item-stores.ts) has no feature-id subfolder — its
 *  root directly holds spec.md/plan.md/etc., because the whole store IS the
 *  one spec that describes that item. Builds the same Specification shape as
 *  buildSpecification(), just addressed by the bare store id. */
async function buildItemSpecification(store: SpecStore, branch?: string): Promise<Specification> {
  // Through the branch: the item's binding lives in its own spec-store.json on
  // that branch, and resolving it from base picks the global default for an
  // item base has never seen — which then names the WRONG primary artifact and
  // reports the spec as empty.
  const descriptor = await methodFor(store.id, undefined, branch);
  let ctx = branch ? { branch } : undefined;
  // Same cause as specTree's item branch: a branch that does not couple
  // the item's marketplace cannot be read through, and the ONE recoverable case falls back
  // to base. The `.catch(() => [])` this replaces caught everything, so an
  // uncoupled branch — and a genuinely broken mount alike — reported the item
  // as having no artifacts at all, which reads as an empty spec rather than as
  // a spec that was never looked for.
  let entries: specfs.SpecEntry[];
  try {
    entries = await specfs.listDir(store.id, ctx);
  } catch (err) {
    if (!(err instanceof MarketplaceNotCoupled)) throw err;
    ctx = undefined;
    entries = await specfs.listDir(store.id);
  }
  const artifacts: Artifact[] = entries
    .filter((e) => e.type === "file" && e.name.endsWith(".md"))
    .map((e) => ({ name: e.name, path: e.path }));
  const artifactNames = new Set(artifacts.map((a) => a.name));

  const primary = leafMarkerFor(descriptor);
  const specBody = artifactNames.has(primary) ? await readOr(`${store.id}/${primary}`, "", ctx) : "";
  const tasksBody = artifactNames.has("tasks.md") ? await readOr(`${store.id}/tasks.md`, "", ctx) : "";
  const tasks = parseTasks(tasksBody);

  return {
    id: store.id,
    store: store.id,
    title: titleFromSpec(specBody, store.label),
    path: store.id,
    ...appTargetValue(specBody),
    artifacts: artifacts.sort(byArtifactOrder(descriptor)),
    ...(await unitPhases(
      descriptor,
      store.id,
      new Set(entries.filter((e) => e.type === "file").map((e) => e.name)),
      async () => derivePhases(descriptor, store.id, store.id, store.id, artifactNames, undefined, await listFilesUnder(store.id, "", ctx), ctx),
    )),
    taskProgress: tasks.length ? { done: tasks.filter((t) => t.done).length, total: tasks.length } : undefined,
  };
}

/** Sort a unit's artifacts by the descriptor's declared order.
 *
 *  Names ABSENT from `artifactOrder` all rank 99 and then fall to
 *  localeCompare — preserved exactly, because spec-kit's list omits design.md
 *  and test-results.md, 23 live features carry a design.md, and re-ranking it
 *  changes Specification.artifacts[] which SC-001 requires be identical. */
function byArtifactOrder(descriptor: MethodDescriptor): (a: Artifact, b: Artifact) => number {
  const order = descriptor.artifactOrder;
  return (a, b) => {
    const ia = order.indexOf(a.name);
    const ib = order.indexOf(b.name);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.name.localeCompare(b.name);
  };
}

/** Recursively collect feature-leaf paths (store-relative, e.g.
 *  "bos/agent-loop/003-foo") under `relPath`. A leaf is a directory that
 *  directly contains spec.md; recursion stops there (a feature's own
 *  sub-content, like a nested skills/ folder, is never itself walked for
 *  further leaves — the presence of spec.md wins). */
async function walkFeatureLeaves(
  storeId: string,
  relPath: string,
  descriptor: MethodDescriptor,
  owner?: SectionSpec,
  /** Read through a LIVE branch: an item's (087). */
  ctx?: specfs.SpecCtx,
): Promise<string[]> {
  // A path owned by a MORE SPECIFIC section belongs to that section's own walk.
  // Without this, OpenSpec's `changes` walk also collects everything under
  // `changes/archive`, and every archived change is discovered twice — once as
  // active work. Single-section descriptors never take this branch.
  if (owner && sectionFor(descriptor, relPath) !== owner) return [];
  const entries = await specfs.listDir(`${storeId}/${relPath}`, ctx);
  if (await isLeafAt(storeId, relPath, entries, descriptor, ctx)) return [relPath];
  const out: string[] = [];
  for (const e of entries) {
    if (e.type === "dir") out.push(...(await walkFeatureLeaves(storeId, `${relPath}/${e.name}`, descriptor, owner, ctx)));
  }
  return out;
}

/** Every root a descriptor's units are discovered under, paired with the
 *  section that owns it.
 *
 *  A `rel: ""` section means "the store root is organised into BOS Projects" —
 *  spec-kit and BMAD. A section with a `rel` owns that subtree directly and has
 *  no Projects in it: OpenSpec's `changes/add-dark-mode` is a unit, not a
 *  Project containing units. Both shapes exist in one store, so discovery walks
 *  SECTIONS and lets each decide. preflight.ts made this distinction from the
 *  start; discovery did not, which is why a store bound to OpenSpec rendered
 *  empty. */
async function discoveryRoots(storeId: string, descriptor: MethodDescriptor): Promise<{ rel: string; section: SectionSpec }[]> {
  const roots: { rel: string; section: SectionSpec }[] = [];
  for (const section of descriptor.sections) {
    if (section.rel) {
      roots.push({ rel: section.rel, section });
      continue;
    }
    for (const project of await listProjects(storeId)) roots.push({ rel: project.id, section });
  }
  return roots;
}

/** Recursively build a project's (or a plain sub-folder's) tree node. Stops
 *  and returns a "feature" node the moment a directory directly contains
 *  spec.md; otherwise keeps descending as a "dir" node. */
async function buildFolderNode(
  storeId: string,
  relPath: string,
  name: string,
  descriptor: MethodDescriptor,
  /** Read through a LIVE branch: an item's (087). */
  ctx?: specfs.SpecCtx,
): Promise<SpecTreeNode> {
  const entries = await specfs.listDir(`${storeId}/${relPath}`, ctx);
  // Tag a node that IS a section root, wherever it sits. Done here rather than
  // at the call site so a NESTED section (OpenSpec's `changes/archive`, which
  // renders inside `changes`) is labelled by the same rule as a top-level one.
  const own = descriptor.sections.find((s) => s.rel && s.rel === relPath);
  // `terminal` is resolved for EVERY node, not just a section root: the client
  // asks "may I edit this file", and a unit five levels inside an archive is as
  // frozen as the folder naming it. `sectionKind` stays on the root alone so the
  // badge marks the boundary rather than every row beneath it.
  const frozen = sectionFor(descriptor, relPath).terminal === true;
  const tag = {
    ...(own ? { sectionKind: own.kind } : {}),
    ...(frozen ? { terminal: true as const } : {}),
  };

  if (await isLeafAt(storeId, relPath, entries, descriptor, ctx)) {
    const files: SpecTreeNode[] = entries
      .filter((e) => e.type === "file")
      .map((e) => ({ type: "file", name: e.name, path: e.path }));
    return { type: "feature", name, path: `${storeId}/${relPath}`, ...tag, children: files };
  }
  const children: SpecTreeNode[] = [];
  for (const e of entries) {
    if (e.type === "dir") children.push(await buildFolderNode(storeId, `${relPath}/${e.name}`, e.name, descriptor, ctx));
    else children.push({ type: "file", name: e.name, path: e.path });
  }
  return { type: "dir", name, path: `${storeId}/${relPath}`, ...tag, children };
}

async function buildProjectNode(storeId: string, project: Project, descriptor: MethodDescriptor): Promise<SpecTreeNode> {
  // Match the "group" node convention: `name` is the directory segment (id),
  // `label` is the human display text — not the same field. A Project is a
  // pure organizational folder — it has no independent activation state of
  // its own (that retired mechanism was 037-project-layer's lightweight
  // per-Project git flow); whether its store is currently writable is a
  // whole-store concern (a real `bos/*` feature branch for user-specs,
  // always false for bos-system-specs), not tracked per node here.
  // A Project may override its store's method (FR-008), so its children must be
  // walked with the descriptor that governs THEM — the store's leaf marker would
  // otherwise decide where a differently-bound Project's features end.
  const own = project.method ? await methodForOrNull(storeId, project.id) : null;
  const effective = own ?? descriptor;
  const node = await buildFolderNode(storeId, project.id, project.id, effective);
  return {
    ...node,
    type: "project",
    label: project.label,
    description: project.description,
    method: effective.id,
    methodBound: !!bindingOf(project),
  };
}

/** The path segment (project/dir id, not display label) a tree node was built
 *  from — used to match an existing base-side node when grafting a draft-only
 *  branch feature into the tree at the right nesting. */
function segmentIdOf(node: SpecTreeNode, storeId: string): string {
  const rel = node.path.startsWith(`${storeId}/`) ? node.path.slice(storeId.length + 1) : node.path;
  return rel.split("/").pop() ?? rel;
}

/** Graft a draft-only feature leaf into `children` at the nesting implied by
 *  `segments` (a store-relative path split on "/"), creating synthetic "dir"
 *  nodes for any intermediate segment not already present on base (e.g. a
 *  project or sub-folder that only exists on the draft branch so far). */
function insertAtPath(children: SpecTreeNode[], storeId: string, prefix: string[], segments: string[], leaf: SpecTreeNode): void {
  const [head, ...rest] = segments;
  if (!head) return;
  const here = [...prefix, head];
  if (rest.length === 0) {
    // A feature already on base at this exact path (same `leaf.path`) must be
    // REPLACED, not duplicated — a leftover/still-diffing draft branch for a
    // feature that's already on base (e.g. a stale bos/* branch never deleted
    // after its own promote) would otherwise graft a second sibling node with
    // an identical path, which both duplicates the sidebar entry and gives
    // React two siblings with the same key (selection then targets whichever
    // one React's reconciler matches first, not the one actually clicked).
    const idx = children.findIndex((c) => c.path === leaf.path);
    if (idx !== -1) children[idx] = leaf;
    else children.push(leaf);
    return;
  }
  // Any container: a loose draft file can sit in a folder that is a FEATURE on
  // base, and a new sibling with the same path is a duplicate row and key.
  let node = children.find((c) => c.type !== "file" && segmentIdOf(c, storeId) === head);
  if (!node) {
    node = { type: "dir", name: head, path: `${storeId}/${here.join("/")}`, children: [] };
    children.push(node);
  }
  node.children = node.children ?? [];
  insertAtPath(node.children, storeId, here, rest, leaf);
}

/** What a store's draft `bos/*` branch changed, as the tree draws it.
 *
 *  `features`: each changed file mapped to its nearest ancestor feature leaf (a
 *  dir directly containing spec.md on that branch), since a changed file's
 *  first path segment is a Project id now, not a feature id. Store-relative,
 *  deduped.
 *
 *  `loose`: changed files that are still ON the branch but under no leaf — a
 *  draft folder whose spec.md was renamed or not yet written. Base draws such a
 *  folder as a plain "dir"; leaving these out made a renamed spec.md vanish from
 *  the tree together with its folder. Files at the store root are excluded, as
 *  base never draws them either. */
async function draftOnBranch(
  storeRoot: string,
  branch: string,
  descriptor: MethodDescriptor,
): Promise<{ features: Set<string>; loose: string[] }> {
  const changed = await draftChangedFiles(storeRoot, branch);
  const allFiles = await listAllBranchFiles(storeRoot, branch);
  const onBranch = new Set(allFiles);
  const leafDirs = leafDirsFromPaths(allFiles, descriptor);
  const features = new Set<string>();
  const loose: string[] = [];
  for (const rel of changed) {
    const parts = rel.split("/");
    let leaf: string | undefined;
    for (let i = parts.length - 1; i > 0; i--) {
      const candidate = parts.slice(0, i).join("/");
      if (leafDirs.has(candidate)) {
        leaf = candidate;
        break;
      }
    }
    if (leaf !== undefined) features.add(leaf);
    else if (parts.length > 1 && onBranch.has(rel)) loose.push(rel);
  }
  return { features, loose };
}

/** All feature folders across all stores, each with derived pipeline status.
 *
 *  Also surfaces features that only exist as drafts on an active `bos/*`
 *  feature branch (020) — pushed AFTER the base scan so a feature touched on
 *  both wins with the draft (more current) version once the client keys a Map
 *  by `path`. Without this, a spec written entirely on a feature branch (the
 *  ordinary case while working through the spec-kit pipeline) has no entry
 *  here at all — `specTree()` already discovers it for the sidebar, but this
 *  function silently didn't, leaving Build Studio's phase graph blank
 *  for exactly the specs a user is most likely to be actively looking at. */
export async function listSpecifications(branch?: string): Promise<Specification[]> {
  await ensureStoresOnce();
  resetStoreReadCache(); // re-evaluate the constitution per request
  const specs: Specification[] = [];
  // Through the branch: an app created on it has no base listing to be found
  // in, and listing base only is exactly why a new app was invisible.
  for (const store of await listStores(branch)) {
    if (store.owner === "item") {
      // Read through the active branch, same as specTree — an item store's
      // artifacts live in the branch-coupled worktree, so an unbranched read
      // reports base's stale titles and phase state.
      try {
        const itemMethod = await methodForOrNull(store.id, undefined, branch);
        const shape = itemMethod ? await onItemBranch(branch, (ctx) => itemShape(store.id, itemMethod, ctx)) : "one";
        if (shape === "sections") specs.push(...(await sectionedItemSpecifications(store, itemMethod!, branch)));
        else if (shape === "features") specs.push(...(await featureItemSpecifications(store, itemMethod!, branch)));
        else specs.push(await buildItemSpecification(store, branch));
      } catch (err) {
        if (!vanishedSince(err, store)) throw err; // see specTree's item branch
      }
      continue;
    }
    const descriptor = await methodForOrNull(store.id);
    // An unresolvable method means we cannot say what a unit even IS in this
    // store, so it contributes no specifications — but the others still do.
    if (!descriptor) continue;
    for (const { rel, section } of await discoveryRoots(store.id, descriptor)) {
      for (const featurePath of await walkFeatureLeaves(store.id, rel, descriptor, section)) {
        specs.push(await buildSpecification(store.id, featurePath));
      }
    }
    await eachDraftBranch(store, async (branch) => {
      const { features } = await draftOnBranch(store.root, branch, descriptor);
      for (const featurePath of features) {
        const files = (await listBranchDirFiles(store.root, branch, featurePath)).map((rel) => `${store.id}/${rel}`);
        specs.push(await buildSpecification(store.id, featurePath, { branch, files }));
      }
    });
  }
  await checkAppTargets(specs, branch);
  return specs.sort((a, b) => (a.store === b.store ? a.id.localeCompare(b.id) : a.store.localeCompare(b.store)));
}

/** Fetch one specification by its store-prefixed path
 *  `<storeId>/<projectId>/.../<NNN-slug>`. Falls back to a draft `bos/*`
 *  branch (020) when the feature has no base copy — same reason as
 *  listSpecifications' fallback above. */
function appTargetValue(requirements: string): Pick<Specification, "appTarget"> {
  const value = appTargetOf(requirements);
  return value ? { appTarget: { value } } : {};
}

/** Set each unit's App Target mismatch (089): against its home — an app's own
 *  spec store, or BOS's — and against the branch it is shown on, its own draft
 *  branch or the one the listing was asked for. A scope is read once per branch;
 *  a branch with none recorded is checked by its home alone. */
async function checkAppTargets(specs: Specification[], listedFor?: string): Promise<void> {
  const targeted = specs.filter((s) => s.appTarget);
  if (targeted.length === 0) return;
  const stores = new Map((await listStores()).map((s) => [s.id, s]));
  const scopes = new Map<string, AppTargetPlace["branch"] | undefined>();
  const branchOf = async (name: string): Promise<AppTargetPlace["branch"] | undefined> => {
    if (!scopes.has(name)) {
      const scope = await getBranchScope(name);
      scopes.set(name, scope ? { name, scope } : undefined);
    }
    return scopes.get(name);
  };
  for (const spec of targeted) {
    const store = stores.get(spec.store);
    const kind = store ? kindOf(store) : undefined;
    const home: AppTargetPlace["home"] =
      kind === "item" ? { kind: "item", itemId: spec.store.slice(ITEM_STORE_PREFIX.length) }
      : kind === "system" || kind === "user-specs" ? { kind: "bos", store: spec.store }
      : { kind: "other" };
    const name = spec.branch ?? listedFor;
    const mismatch = appTargetMismatch(spec.appTarget!.value, { home, ...(name ? { branch: await branchOf(name) } : {}) });
    if (mismatch) spec.appTarget = { ...spec.appTarget!, mismatch };
  }
}

export async function getSpecification(fullPath: string): Promise<Specification | undefined> {
  const spec = await findSpecification(fullPath);
  if (spec) await checkAppTargets([spec]);
  return spec;
}

async function findSpecification(fullPath: string): Promise<Specification | undefined> {
  const safe = fullPath.replace(/[^a-zA-Z0-9._/-]/g, "");
  const [storeId, ...rest] = safe.split("/");
  if (!storeId) return undefined;
  resetStoreReadCache();
  const id = rest.join("/");
  if (!id) {
    // A bare store id addresses an item-owned store's one implicit feature —
    // every other store requires a `<storeId>/<projectId>/.../<featureId>` path.
    const store = (await listStores()).find((s) => s.id === storeId);
    return store?.owner === "item" ? buildItemSpecification(store) : undefined;
  }
  if (await specfs.exists(`${storeId}/${id}`)) return buildSpecification(storeId, id);

  const store = (await listStores()).find((s) => s.id === storeId);
  if (!store) return undefined;
  let found: { branch: string; files: string[] } | undefined;
  await eachDraftBranch(store, async (branch) => {
    if (found) return;
    const files = (await listBranchDirFiles(store.root, branch, id)).map((rel) => `${storeId}/${rel}`);
    if (files.length > 0) found = { branch, files };
  });
  return found ? buildSpecification(storeId, id, found) : undefined;
}

/** Sort every level of a tree by display label — `listDir`/`listProjects`
 *  return filesystem/git-listing order, and the draft-branch overlay above
 *  appends grafted nodes to whatever order `children` was already in, so
 *  neither source is scan-friendly on its own. `label ?? name` sorts a
 *  feature by its raw `NNN-slug` (numeric-ish order, no `label` set) and a
 *  labelled project alphabetically by its human label. Returns new arrays —
 *  doesn't mutate the input, since callers may still hold references to it. */
function sortTreeNodes(nodes: SpecTreeNode[]): SpecTreeNode[] {
  return [...nodes]
    .sort((a, b) => (a.label ?? a.name).localeCompare(b.label ?? b.name, undefined, { numeric: true, sensitivity: "base" }))
    .map((n) => (n.children ? { ...n, children: sortTreeNodes(n.children) } : n));
}

/** An item store's artifacts, recursing into sub-folders. An item's `spec/`
 *  folder is a flat feature leaf as far as the pipeline is concerned, but it
 *  routinely contains real sub-directories (`checklists/`, `e2e/`, `contracts/`
 *  — spec-kit's own template layout puts artifacts there). Listing only
 *  top-level files hid every one of them from Build Studio, which read as "this
 *  item has no checklists" rather than "they exist but aren't shown".
 *
 *  `depth` bounds the walk: these are spec folders, not arbitrary trees, and an
 *  unbounded recursion here would follow anything a marketplace item happens to
 *  ship inside `spec/`. Hitting it is logged, never silent — a silently
 *  truncated tree reads as "there is nothing there".
 *
 *  `branch` is the active feature branch, threaded so the listing comes from the
 *  same place writes go.
 *
 *  listDir is deliberately NOT wrapped in a catch: an unreadable spec folder is
 *  a real failure, and swallowing it renders the item as having no artifacts at
 *  all, which is exactly how the item-store history bug stayed invisible. */
/** Was this store, listed a moment ago, gone when it was read? */
function vanishedSince(err: unknown, store: SpecStore): boolean {
  return err instanceof UnknownSpecStore && err.storeId === store.id;
}

async function itemStoreChildren(dir: string, branch?: string, depth = 0): Promise<SpecTreeNode[]> {
  if (depth > MAX_ITEM_SPEC_DEPTH) {
    logger().warn(COMPONENT, "item spec tree truncated at max depth", { dir, depth: MAX_ITEM_SPEC_DEPTH });
    return [];
  }
  const entries = await specfs.listDir(dir, branch ? { branch } : undefined);
  const out: SpecTreeNode[] = [];
  for (const e of entries) {
    if (e.type === "file") {
      out.push({ type: "file", name: e.name, path: e.path });
    } else {
      out.push({ type: "dir", name: e.name, path: e.path, children: await itemStoreChildren(e.path, branch, depth + 1) });
    }
  }
  return sortTreeNodes(out);
}

/** Every store as a group node (Projects -> arbitrary sub-folders -> feature
 *  leaves -> files, or an item store's single synthetic feature). */
export async function specTree(branch?: string): Promise<SpecTreeNode[]> {
  await ensureStoresOnce();
  resetStoreReadCache(); // a rebound store must not render through its old descriptor
  // WHICH item this branch is for. Every item of a marketplace lives in the
  // SAME repo, so "is this store on the branch" is true of all of them at
  // once and cannot distinguish the one being worked on — eleven rows reported
  // the branch for a change that concerned one, which reads as the branch
  // having been created everywhere all over again.
  //
  // The scope has recorded the item from the start (`itemId`) and nothing read
  // it. Resolved ONCE here, not per store: it is one file read, and doing it in
  // the loop would repeat it for every installed item.
  const scope = branch ? await getBranchScope(branch) : undefined;
  // Tolerant of BOTH shapes on the way in. The route now stores one canonical
  // form, but scope files written before it exist on disk carrying the store id
  // — and prefixing that again produced `item-item-<id>`, which matched nothing
  // and badged nothing. A reader that only understands the shape it prefers
  // turns old data into silence.
  const scopedItemStore =
    scope?.kind === "marketplace-item" && scope.itemId
      ? `${ITEM_STORE_PREFIX}${scope.itemId.startsWith(ITEM_STORE_PREFIX) ? scope.itemId.slice(ITEM_STORE_PREFIX.length) : scope.itemId}`
      : undefined;

  /** Is THIS store coupled to the active branch — i.e. do its edits ride it?
   *
   *  Answered per store because the sidebar could not answer it at all. Its
   *  header badge painted the conversation's branch on every `owner: "user"`
   *  store from client state, which was right while user-specs was the only one
   *  — and 050 made every registered repository `owner: "user"` too, so an
   *  unrelated `police-mcp` advertised "Editable on bos/<feature>" for a branch
   *  it does not contain. One global cannot answer a per-store question.
   *
   *  The rule is the SAME one the Supervisor couples by (coupled-repos.mjs), so
   *  what the tree claims and what git actually holds cannot drift apart:
   *    bos-core          user-specs
   *    marketplace-item  that item's store
   *    repository        that repository
   *  An unscoped branch couples user-specs and no marketplace (071 FR-024), so
   *  it claims user-specs only. */
  const storeIsOnBranch = (store: SpecStore): boolean => {
    if (!branch) return false;
    if (store.owner === "system") return false; // read-only; never branched
    switch (scope?.kind) {
      case "marketplace-item":
        return store.id === scopedItemStore;
      case "repository":
        return store.id === scope.repoId;
      case "bos-core":
        return store.id === "user-specs";
      default:
        return store.id === "user-specs";
    }
  };
  const groups: SpecTreeNode[] = [];
  // Through the branch — see listSpecifications. An item that exists ONLY on
  // this branch is the app the user just created; off the branch it is
  // correctly absent, because there it does not exist yet.
  for (const store of await listStores(branch)) {
    if (store.owner === "item") {
      // An item store's artifacts live in the branch-coupled marketplace
      // worktree, so the tree MUST be read through the same branch its writes
      // go to. Reading it unbranched showed base's copy — stale sizes and a
      // missing/older file list — while every write landed on the branch.
      // Branch coupling is SCOPED: a bos-core or repository branch does not
      // mount that marketplace, and reading an item store through it throws. Falling
      // back to base for that one case keeps the rest of the sidebar alive —
      // and says so on the row, rather than presenting base as the branch.
      let files: SpecTreeNode[];
      let offBranch: string | undefined;
      // Resolved ONCE and carried on BOTH the group and its synthetic row (see
      // below). It also decides the row's children (087): an item that is one
      // spec lists its files; one whose method keeps its work in named sections
      // (OpenSpec) lists those, with their units, as a repository does.
      const itemDescriptor = await methodForOrNull(store.id, undefined, branch);
      const childrenOn = async (b?: string) => {
        const ctx = b ? { branch: b } : undefined;
        const shape = itemDescriptor ? await itemShape(store.id, itemDescriptor, ctx) : "one";
        if (shape === "one") return itemStoreChildren(store.id, b);
        // An app of features (092): its folders, as a Project's — features,
        // and any plain folder grouping them — and any loose file beside them,
        // which would otherwise be in the app and nowhere in its row.
        if (shape === "features") {
          const entries = await specfs.listDir(store.id, ctx);
          const nodes: SpecTreeNode[] = entries.filter((e) => e.type === "file").map((e) => ({ type: "file", name: e.name, path: e.path }));
          for (const e of entries) if (e.type === "dir") nodes.push(await buildFolderNode(store.id, e.name, e.name, itemDescriptor!, ctx));
          return sortTreeNodes(nodes);
        }
        // The store itself first: a section missing from a store is absent
        // (`exists` says false), but so is every section of a store that has
        // VANISHED since the listing — and an uninstalled item would then show
        // as an empty row instead of being left out. Listing its root throws
        // UnknownSpecStore for exactly that case.
        await specfs.listDir(store.id, ctx);
        return namedSectionNodes(store.id, itemDescriptor!, ctx);
      };
      try {
        try {
          files = await childrenOn(branch);
        } catch (err) {
          if (!(err instanceof MarketplaceNotCoupled)) throw err;
          offBranch = `not part of ${branch}`;
          files = await childrenOn();
        }
      } catch (err) {
        // Uninstalled since the listing above (another window, a purge): left
        // out, as the next listing would leave it — not the whole tree failed.
        if (vanishedSince(err, store)) continue;
        throw err;
      }
      // Only the item the branch is FOR. A branch for a NEW app, with no
      // itemId recorded yet, couples the marketplace but cannot say which
      // item — so it says nothing rather than badging all of them or
      // guessing one.
      const liveBranch = branch && !offBranch && store.id === scopedItemStore ? branch : undefined;
      // Resolved ONCE and carried on BOTH the group and its synthetic row. The
      // row is what the sidebar draws (item groups are flattened under their
      // marketplace's heading, so the group header never appears) — but a group
      // node that reports no method while its own child reports one is a tree
      // that contradicts itself, and every non-UI reader asking "what method is
      // this store on" would get undefined for items only.
      const itemMethod = itemDescriptor?.id;
      groups.push({
        type: "group",
        name: store.id,
        label: store.label,
        path: store.id,
        owner: store.owner,
        writable: store.writable,
        requiresPromote: store.requiresPromote,
        originLabel: store.originLabel,
        ...(store.marketplaceId ? { marketplaceId: store.marketplaceId } : {}),
        bindingScope: bindingScopeOf(store),
        projectUnit: projectsAre(store),
        storeKind: kindOf(store),
        method: itemMethod,
        // The SAME pair the binding chain resolves (`workflow ?? method`) —
        // reading only `method` here reported "inherited the default" for an
        // item that had been explicitly bound, since `workflow` is the key the
        // write side records.
        methodBound: !!bindingOf(store),
        ...(liveBranch ? { liveBranch } : {}),
        ...(offBranch ? { offBranch } : {}),
        // The synthetic node IS the item's row in the sidebar (item groups are
        // flattened under their marketplace's heading, so the group header itself
        // is never drawn). It therefore has to carry the binding, or an item
        // store would have nowhere to hang its method picker.
        children: sortTreeNodes([
          {
            type: "feature",
            name: store.label,
            path: store.id,
            owner: store.owner,
            writable: store.writable,
            method: itemMethod,
            methodBound: !!bindingOf(store),
            ...(liveBranch ? { liveBranch } : {}),
            ...(offBranch ? { offBranch } : {}),
            children: files,
          },
        ]),
      });
      continue;
    }
    const descriptor = await methodForOrNull(store.id);
    if (!descriptor) {
      // The store still APPEARS, carrying the reason. A missing group reads as
      // data loss; a present one saying "method not installed" is diagnosable.
      groups.push({
        type: "group",
        name: store.id,
        label: store.label,
        path: store.id,
        owner: store.owner,
        writable: false,
        requiresPromote: store.requiresPromote,
        methodMissing: bindingOf(store) ?? "unknown",
        children: [],
      });
      continue;
    }
    const children: SpecTreeNode[] = [];
    if (descriptor.sections.some((section) => !section.rel)) {
      for (const project of await listProjects(store.id)) {
        children.push(await buildProjectNode(store.id, project, descriptor));
      }
    }
    children.push(...(await namedSectionNodes(store.id, descriptor)));
    // Draft branches (020): features being worked on `bos/*` store branches,
    // rendered read-only from base without any checkout or preview. Grafted
    // into the tree at their real nesting (project + any sub-folders), which
    // may not exist on base yet if the project itself is draft-only so far.
    await eachDraftBranch(store, async (branch) => {
      const { features, loose } = await draftOnBranch(store.root, branch, descriptor);
      for (const featurePath of features) {
        const all = await listBranchDirFiles(store.root, branch, featurePath);
        const parts = featurePath.split("/");
        const files: SpecTreeNode[] = all.map((rel) => ({
          type: "file",
          name: rel.split("/").slice(parts.length).join("/") || (rel.split("/").pop() ?? rel),
          path: `${store.id}/${rel}`,
          branch,
        }));
        const leaf: SpecTreeNode = { type: "feature", name: parts[parts.length - 1], path: `${store.id}/${featurePath}`, branch, children: files };
        insertAtPath(children, store.id, [], parts, leaf);
      }
      for (const rel of loose) {
        const parts = rel.split("/");
        insertAtPath(children, store.id, [], parts, { type: "file", name: parts[parts.length - 1], path: `${store.id}/${rel}`, branch });
      }
    });
    groups.push({
      type: "group",
      name: store.id,
      label: store.label,
      path: store.id,
      owner: store.owner,
      writable: store.writable,
      requiresPromote: store.requiresPromote,
      method: descriptor.id,
      ...(storeIsOnBranch(store) ? { liveBranch: branch } : {}),
      bindingScope: bindingScopeOf(store),
      projectUnit: projectsAre(store),
      storeKind: kindOf(store),
      methodBound: !!bindingOf(store),
      children: sortTreeNodes(children),
    });
  }
  return groups;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "feature"
  );
}

/** Next spec-kit feature id WITHIN A PROJECT: `NNN-slug`, NNN = max existing +
 *  1 across that project's whole subtree (not the store's, and not
 *  top-level-only — numbering is per-project since 033). `projectPath` is
 *  `<storeId>/<projectId>[/<subfolder>...]`; the new feature is created
 *  directly under it. Returns `<projectPath>/<NNN-slug>`. */
export async function nextFeatureId(name: string, projectPath: string): Promise<string> {
  await ensureStoresOnce();
  resetStoreReadCache(); // allocate under the store's CURRENT method, not a cached one
  const [storeId, ...projRest] = projectPath.split("/");
  const store = (await listStores()).find((s) => s.id === storeId);
  if (!store) throw new Error(`Unknown spec store "${storeId}".`);
  if (store.owner === "item") {
    throw new Error(`Store "${store.id}" is an item-owned spec store — it can only ever hold that item's one spec.`);
  }
  const projRel = projRest.join("/");
  if (!projRel) throw new Error(`nextFeatureId requires a project path, e.g. "${storeId}/<projectId>".`);

  const descriptor = await methodFor(storeId);
  // The section the new unit will LIVE in, not the first one declared. Under
  // OpenSpec the two coincide only because `changes` happens to be first.
  const section = sectionFor(descriptor, projRel);
  const leaves = await walkFeatureLeaves(storeId, projRel, descriptor);
  let max = 0;
  for (const leaf of leaves) {
    const m = (leaf.split("/").pop() ?? "").match(/^(\d+)/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const topEntries = await specfs.listDir(`${storeId}/${projRel}`);
  const taken = new Set(topEntries.filter((e) => e.type === "dir").map((e) => e.name));

  const slug = slugify(name);
  // `numbering: "none"` skips NNN- allocation entirely — OpenSpec names a
  // change by slug alone, and prefixing it would invent an ordering the
  // framework does not have.
  const base = section.numbering === "none" ? slug : `${String(max + 1).padStart(3, "0")}-${slug}`;
  let id = base;
  let suffix = 2;
  while (taken.has(id)) id = `${base}-${suffix++}`;
  return `${storeId}/${projRel}/${id}`;
}
