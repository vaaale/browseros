import "server-only";
import type { UpstreamFetch } from "./upstream-fetch";
import type { WorkflowOp } from "./authoring";
import type { CustomiseEdit, CustomiseResult, CustomiseScope, MethodDescriptor, MethodMap, MethodPerson, MethodTopology } from "./types";

export type { MethodMap, MethodMapNode, MethodPerson, MethodTopology } from "./types";

// THE way a method pack supplies its upstream logic (074 FR-002): what to fetch
// and how to lay it out as a release. BOS owns everything around it — the
// release store, staging, validation, activation, rollback (`releases.ts`) —
// and the fetching itself (`upstream-fetch.ts`): a source only reads the
// directories it is handed and writes files into `outDir`. An item's plugin
// registers one through `sdk.registerMethodSource`, bound to the item's id.

export interface MethodSourceContext {
  /** Fetch and unpack upstream archives; nothing fetched is ever executed. */
  fetch: UpstreamFetch;
  /** The active release's root, when there is one — to report what changed. */
  currentRoot?: string;
}

/** One install question, as BOS's setup form renders it (075 FR-006). */
export interface SetupQuestion {
  key: string;
  prompt: string;
  type: "text" | "longtext" | "single" | "multi";
  options?: { value: string; label: string }[];
  default?: string | string[] | boolean | number;
  /** "user" answers are personal; "team" answers are shared by a project. */
  scope: "team" | "user";
}

export interface SetupAnswers {
  team: Record<string, unknown>;
  user: Record<string, unknown>;
}

export interface HomeWorkflowContext {
  roots: string[];
  projectRoot: string;
  runtimeDir: string;
}

/** One of a home's workflows: the home's own (`project`) or the method's. */
export interface HomeWorkflow {
  name: string;
  where: "project" | "method";
  selected: boolean;
  description?: string;
  /** Its structure, for the editor: each step and what it requires. */
  steps?: { id: string; label?: string; requires: string[] }[];
}

/** What a home-workflow change wrote (or, dry, would write): each file whole. */
export interface HomeWorkflowWrite {
  files: { file: string; before: string; after: string }[];
  notes?: string[];
}

export interface MethodSource {
  /** The latest upstream version, and optionally a note for the user. */
  check(ctx: MethodSourceContext): Promise<{ latest: string; notes?: string[] }>;
  /** Lay `version` out in `outDir`: `skills/<id>/`, `runtime/`, `upstream.json`, and
   *  whatever else the pack's adapter reads. Returns notes for the report. */
  stage(ctx: MethodSourceContext & { version: string; outDir: string }): Promise<{ notes?: string[] }>;
  /** The install questions of the method's modules, read from its content
   *  roots (075). Optional: a method with nothing to ask has no Setup. */
  setup?(ctx: { roots: string[] }): Promise<{ modules: { code: string; label?: string; questions: SetupQuestion[] }[] }>;
  /** Write the method's OWN config into a project's runtime directory from the
   *  stored answers and selection (075). BOS decides when; the pack decides
   *  what the files are. Never writes the user's override layer. */
  renderConfig?(ctx: { roots: string[]; projectRoot: string; runtimeDir: string; selected: string[]; answers: SetupAnswers }): Promise<{ written: string[] }>;
  /** The method's workflow for one home (084): `base` as that home's own files
   *  shape it — OpenSpec's resolved schema. Must keep `base.id` and pass
   *  `validateDescriptor`. `runtimeDir` is the home's `projectRuntime.dir`. */
  descriptorFor?(ctx: {
    roots: string[];
    base: MethodDescriptor;
    projectRoot: string;
    runtimeDir?: string;
    /** One unit's files, when the workflow is asked for a unit (085): a unit
     *  may keep its own — an OpenSpec change records its schema. */
    unit?: { read(rel: string): Promise<string | undefined> };
  }): Promise<MethodDescriptor>;
  /** Workflows that live in the PROJECT (085): OpenSpec's schemas, forked into
   *  `openspec/schemas/<name>/` and selected in `config.yaml`. BOS gates every
   *  write by the store and confines it to `runtimeDir`; the method owns the
   *  format. A refusal throws an Error named "HomeWorkflowRefused". */
  homeWorkflows?: {
    /** What the method calls them, for the tab ("Schemas"). */
    label: string;
    list(ctx: HomeWorkflowContext): Promise<{ workflows: HomeWorkflow[] }>;
    fork(ctx: HomeWorkflowContext & { from: string; name: string; dryRun: boolean }): Promise<HomeWorkflowWrite>;
    select(ctx: HomeWorkflowContext & { name: string; dryRun: boolean }): Promise<HomeWorkflowWrite>;
    edit(ctx: HomeWorkflowContext & { name: string; op: WorkflowOp; dryRun: boolean }): Promise<HomeWorkflowWrite>;
  };
  /** The method's Map for the selected modules, from its content roots (076). */
  map?(ctx: { roots: string[]; selected: string[] }): Promise<MethodMap>;
  /** Inside one workflow (077); null for a skill the method does not have.
   *  With a project, the values that project runs (its overrides merged). */
  topology?(ctx: { roots: string[]; skill: string; projectRoot?: string; runtimeDir?: string }): Promise<MethodTopology | null>;
  /** The method's personas and what each runs (077). */
  people?(ctx: { roots: string[]; projectRoot?: string; runtimeDir?: string }): Promise<{ people: MethodPerson[] }>;
  /** Change a workflow's customisation in the project's (or the user's) own
   *  override layer (078); with `dryRun`, write nothing and show what would
   *  change. An edit the method cannot express throws an Error whose `name` is
   *  "CustomiseRefused", with the reason as its message. */
  customize?(ctx: {
    roots: string[];
    skill: string;
    projectRoot: string;
    runtimeDir: string;
    scope: CustomiseScope;
    edit: CustomiseEdit;
    dryRun: boolean;
  }): Promise<CustomiseResult>;
}

const KEY = "__bos_method_sources__" as const;

/** On globalThis: instrumentation and the route handlers are separate module
 *  graphs, and an item's plugin registers in one while a route reads in another. */
function sources(): Map<string, MethodSource> {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, MethodSource>();
  return g[KEY] as Map<string, MethodSource>;
}

export function registerMethodSource(packId: string, source: MethodSource): void {
  sources().set(packId, source);
}

export function unregisterMethodSource(packId: string): void {
  sources().delete(packId);
}

export function methodSource(packId: string): MethodSource | undefined {
  return sources().get(packId);
}
