import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "@/os/path-exists";
import * as specfs from "@/lib/dev/spec-fs";
import { getStore, type SpecStore } from "@/lib/specs/stores";

// spec-kit's scripts, answered in BOS's homes (091 FR-004).
//
// spec-kit · BOS runs upstream's own commands, and each tells the agent to run
// one of upstream's bash scripts and parse its JSON. Those scripts hard-code
// `<repo>/specs/<feature>/` and `.specify/`; none of BOS's homes has either —
// a user-specs Project keeps features at `<project>/NNN-…/`, the system store
// is read-only, and an app's specs are the app's own spec store. So the
// flavor's skills are rendered with the `speckit_script` tool in place of the
// script (render.ts, `script: "bos"`), and this answers what the script would:
// the same keys and the same refusals, with paths the agent's own tools read —
// `/Specs/<store>/…` for `file_*`, `item-<id>/…` for `app_spec_*`.
//
// Upstream finds "the current feature" in `.specify/feature.json`, written by
// specify; BOS's flavor mount is read-only and a conversation can work on
// several features, so the agent names it: `feature`, store-prefixed.
//
// Templates resolve as upstream's `resolve_template_content` does for a
// project with BOS's preset installed: the flavor's templates mount — BOS's
// preset over spec-kit's runtime (methodTemplateRoots).
//
// Writes (setup-plan's plan.md) go through spec-fs, so the store's gate — a
// writable store and a feature branch — is the one that decides.

export const SPECKIT_SCRIPTS = ["check-prerequisites", "setup-plan", "setup-tasks", "resolve-template"] as const;
type Script = (typeof SPECKIT_SCRIPTS)[number];

export interface SpeckitScriptInput {
  script: string;
  args?: string;
  /** The unit, store-prefixed (`user-specs/<project>/<NNN-slug>`, `item-<id>/<NNN-slug>`, or `item-<id>` for an app that is one spec); a `/Specs/` prefix is accepted. */
  feature?: string;
}

/** A feature as the scripts see it: its store-prefixed path, and how the agent addresses it. */
interface Feature {
  store: SpecStore;
  unit: string;
  methodId: string;
  /** The agent's path for a store-prefixed one. */
  shown: (storePath: string) => string;
}

const OPTIONS: Record<Script, { flags: string[]; valued: string[]; positional: number }> = {
  "check-prerequisites": { flags: ["--json", "--require-tasks", "--require-spec", "--include-tasks", "--paths-only"], valued: ["--template"], positional: 0 },
  "setup-plan": { flags: ["--json"], valued: [], positional: 0 },
  "setup-tasks": { flags: ["--json"], valued: [], positional: 0 },
  "resolve-template": { flags: ["--json"], valued: [], positional: 1 },
};

function parseArgs(script: Script, args: string): { flags: Set<string>; values: Map<string, string>; positional: string[] } {
  const spec = OPTIONS[script];
  const words = args.trim() ? args.trim().split(/\s+/) : [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (spec.flags.includes(w)) flags.add(w);
    else if (spec.valued.includes(w)) {
      const v = words[++i];
      if (!v || v.startsWith("--")) throw new Error(`ERROR: ${w} requires a value`);
      values.set(w, v);
    } else if (w.startsWith("-")) throw new Error(`ERROR: Unknown option '${w}'.`);
    else if (positional.length < spec.positional) positional.push(w);
    else throw new Error(`ERROR: Unexpected argument '${w}'`);
  }
  return { flags, values, positional };
}

const normalize = (raw: string | undefined) => (raw ?? "").trim().replace(/^\/?Specs\//, "").replace(/^\/+|\/+$/g, "");

async function storeOf(storeId: string, ctx?: specfs.SpecCtx): Promise<SpecStore> {
  const store = (await getStore(storeId)) ?? (ctx?.branch ? await getStore(storeId, ctx.branch) : undefined);
  if (!store) throw new Error(`No spec store "${storeId}" — \`feature\` is store-prefixed, e.g. user-specs/<project>/<NNN-slug> or item-<id>.`);
  return store;
}

/** The method of a home, which must be a flavor of spec-kit: its templates
 *  stand in for `.specify/`. Vanilla spec-kit runs upstream's own scripts in
 *  its repository, and another method has none of these. */
async function speckitFlavorOf(storeId: string, project: string | undefined, what: string, ctx?: specfs.SpecCtx): Promise<string> {
  const { methodForStore } = await import("@/lib/specs/pipeline");
  const method = await methodForStore(storeId, project, ctx?.branch);
  if (method.flavor?.of !== "spec-kit") throw new Error(`speckit_script serves spec-kit · BOS; ${what} is under ${method.label ?? method.id}.`);
  return method.id;
}

async function resolveFeature(raw: string | undefined, ctx?: specfs.SpecCtx): Promise<Feature> {
  const feature = normalize(raw);
  if (!feature) {
    throw new Error(
      "speckit_script needs `feature`: the feature you are working on, store-prefixed — `user-specs/<project>/<NNN-slug>`, or `item-<id>/<NNN-slug>` in an app.",
    );
  }
  const [storeId, ...rest] = feature.split("/");
  const store = await storeOf(storeId, ctx);
  if (store.owner === "item") {
    const methodId = await speckitFlavorOf(storeId, undefined, feature, ctx);
    const { methodForStore, itemShape } = await import("@/lib/specs/pipeline");
    const shape = await itemShape(storeId, await methodForStore(storeId, undefined, ctx?.branch), ctx);
    if (shape === "features") {
      // An app of features (092): a feature is one of its numbered folders.
      const features = (await orAbsentEntries(storeId, ctx)).filter((e) => e.type === "dir").map((e) => `${storeId}/${e.name}`);
      if (!rest.length || !features.includes(feature)) {
        throw new Error(`${rest.length ? `No feature "${feature}". ` : ""}${storeId} is a project of features: name one — ${features.join(", ") || "(none yet: app_spec_create makes one)"}.`);
      }
      return { store, unit: feature, methodId, shown: (p) => p };
    }
    // An app that is one spec: its folder is the feature.
    if (rest.length) throw new Error(`An app's feature is the app itself: pass "${storeId}".`);
    return { store, unit: storeId, methodId, shown: (p) => p };
  }
  if (rest.length < 2) throw new Error(`"${feature}" is not a feature: name one inside a Project, e.g. ${storeId}/<project>/<NNN-slug>.`);
  const parent = path.posix.dirname(feature);
  const siblings = (await orAbsentEntries(parent, ctx)).filter((e) => e.type === "dir").map((e) => e.name);
  if (!siblings.includes(path.posix.basename(feature))) {
    throw new Error(`No feature "${feature}". ${parent} holds: ${siblings.join(", ") || "(nothing)"}.`);
  }
  return { store, unit: feature, methodId: await speckitFlavorOf(storeId, rest[0], feature, ctx), shown: (p) => `/Specs/${p}` };
}

/** Whose templates `resolve-template` reads. It needs no feature — upstream's
 *  needs only the project — and `speckit-specify` resolves the spec template
 *  BEFORE the feature exists: so a Project, a store, a feature, or nothing (a
 *  new app, which has no store yet: spec-kit · BOS as BOS's homes resolve it). */
async function templatesMethodOf(raw: string | undefined, ctx?: specfs.SpecCtx): Promise<string> {
  const home = normalize(raw);
  if (!home) {
    const { resolveBinding } = await import("../resolve");
    return resolveBinding("spec-kit", "user-specs").method.id;
  }
  const [storeId, project] = home.split("/");
  const store = await storeOf(storeId, ctx);
  return speckitFlavorOf(storeId, store.owner === "item" ? undefined : project, home, ctx);
}

/** A directory's entries, or none when it does not exist. */
async function orAbsentEntries(dir: string, ctx?: specfs.SpecCtx): Promise<specfs.SpecEntry[]> {
  const entries = await orAbsent(specfs.listDir(dir, ctx));
  return entries ?? [];
}

/** The template `name` as upstream resolves it in a project with BOS's preset:
 *  the first layer of the method's templates mount that has it. */
async function resolveTemplate(methodId: string, name: string): Promise<{ file: string; content: string } | undefined> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`ERROR: not a template name: ${JSON.stringify(name)}`);
  const { methodTemplateRoots } = await import("../releases");
  for (const root of await methodTemplateRoots(methodId)) {
    const content = await orAbsent(fs.readFile(path.join(root, "templates", `${name}.md`), "utf8"));
    if (content !== undefined) return { file: `/Methods/${methodId}/templates/templates/${name}.md`, content };
  }
  return undefined;
}

async function requireTemplate(f: Feature, name: string): Promise<{ file: string; content: string }> {
  const t = await resolveTemplate(f.methodId, name);
  if (!t) throw new Error(`ERROR: Could not resolve required ${name} from the template override stack for ${f.shown(f.store.id)}`);
  return t;
}

async function fileIn(f: Feature, name: string, ctx?: specfs.SpecCtx): Promise<string | undefined> {
  return orAbsent(specfs.readFile(`${f.unit}/${name}`, ctx));
}

/** Upstream's optional design documents, in its order. */
async function availableDocs(f: Feature, includeTasks: boolean, ctx?: specfs.SpecCtx): Promise<string[]> {
  const docs: string[] = [];
  for (const name of ["research.md", "data-model.md"]) if ((await fileIn(f, name, ctx)) !== undefined) docs.push(name);
  if ((await orAbsentEntries(`${f.unit}/contracts`, ctx)).length) docs.push("contracts/");
  if ((await fileIn(f, "quickstart.md", ctx)) !== undefined) docs.push("quickstart.md");
  if (includeTasks && (await fileIn(f, "tasks.md", ctx)) !== undefined) docs.push("tasks.md");
  return docs;
}

function paths(f: Feature) {
  const dir = f.shown(f.unit);
  return {
    FEATURE_DIR: dir,
    FEATURE_SPEC: f.shown(`${f.unit}/spec.md`),
    IMPL_PLAN: f.shown(`${f.unit}/plan.md`),
    TASKS: f.shown(`${f.unit}/tasks.md`),
    BRANCH: f.unit === f.store.id ? f.store.id.replace(/^item-/, "") : path.posix.basename(f.unit),
  };
}

async function checkPrerequisites(f: Feature, o: ReturnType<typeof parseArgs>, ctx?: specfs.SpecCtx): Promise<object> {
  const p = paths(f);
  if (o.flags.has("--paths-only")) {
    return { REPO_ROOT: f.shown(f.store.id), BRANCH: p.BRANCH, FEATURE_DIR: p.FEATURE_DIR, FEATURE_SPEC: p.FEATURE_SPEC, IMPL_PLAN: p.IMPL_PLAN, TASKS: p.TASKS };
  }
  const plan = await fileIn(f, "plan.md", ctx);
  if (plan === undefined) throw new Error(`ERROR: plan.md not found in ${p.FEATURE_DIR}\nRun /speckit-plan first to create the implementation plan.`);
  if (!plan.length) {
    throw new Error(`ERROR: plan.md is empty in ${p.FEATURE_DIR}\nPopulate it, or remove the empty file and rerun /speckit-plan with a valid plan template.`);
  }
  if (o.flags.has("--require-spec") && (await fileIn(f, "spec.md", ctx)) === undefined) {
    throw new Error(`ERROR: spec.md not found in ${p.FEATURE_DIR}\nRun /speckit-specify first to create the feature specification.`);
  }
  if (o.flags.has("--require-tasks") && (await fileIn(f, "tasks.md", ctx)) === undefined) {
    throw new Error(`ERROR: tasks.md not found in ${p.FEATURE_DIR}\nRun /speckit-tasks first to create the task list.`);
  }
  const docs = await availableDocs(f, o.flags.has("--include-tasks"), ctx);
  const name = o.values.get("--template");
  if (!name) return { FEATURE_DIR: p.FEATURE_DIR, AVAILABLE_DOCS: docs };
  return { FEATURE_DIR: p.FEATURE_DIR, AVAILABLE_DOCS: docs, TEMPLATE_CONTENT: (await requireTemplate(f, name)).content };
}

async function setupPlan(f: Feature, ctx?: specfs.SpecCtx): Promise<object> {
  const p = paths(f);
  if ((await fileIn(f, "plan.md", ctx)) === undefined) {
    const t = await resolveTemplate(f.methodId, "plan-template");
    if (!t) throw new Error("ERROR: Plan template not found; no new plan.md was created.\nRestore a valid plan template and rerun plan setup.");
    if (!t.content.length) throw new Error("ERROR: Plan template is empty; no new plan.md was created.\nRestore a valid plan template and rerun plan setup.");
    await specfs.writeFile(`${f.unit}/plan.md`, t.content, ctx);
  }
  return { FEATURE_SPEC: p.FEATURE_SPEC, IMPL_PLAN: p.IMPL_PLAN, FEATURE_DIR: p.FEATURE_DIR, BRANCH: p.BRANCH };
}

async function setupTasks(f: Feature, ctx?: specfs.SpecCtx): Promise<object> {
  const p = paths(f);
  if ((await fileIn(f, "plan.md", ctx)) === undefined) throw new Error(`ERROR: plan.md not found in ${p.FEATURE_DIR}\nRun /speckit-plan first to create the implementation plan.`);
  if ((await fileIn(f, "spec.md", ctx)) === undefined) throw new Error(`ERROR: spec.md not found in ${p.FEATURE_DIR}\nRun /speckit-specify first to create the feature structure.`);
  const docs = await availableDocs(f, false, ctx);
  const t = await requireTemplate(f, "tasks-template");
  return { FEATURE_DIR: p.FEATURE_DIR, AVAILABLE_DOCS: docs, TASKS_TEMPLATE: t.file, TASKS_TEMPLATE_CONTENT: t.content };
}

/** Run one of upstream's scripts for a feature; its JSON answer, as a string.
 *  Throws upstream's error text (paths as BOS's) where the script exits 1. */
export async function runSpeckitScript(input: SpeckitScriptInput, ctx?: specfs.SpecCtx): Promise<string> {
  const script = SPECKIT_SCRIPTS.find((s) => s === input.script);
  if (!script) {
    throw new Error(`No spec-kit script "${input.script}". speckit_script runs: ${SPECKIT_SCRIPTS.join(", ")}.`);
  }
  const o = parseArgs(script, input.args ?? "");
  if (script === "resolve-template") {
    const name = o.positional[0];
    if (!name) throw new Error("ERROR: Template name is required");
    const methodId = await templatesMethodOf(input.feature, ctx);
    const t = await resolveTemplate(methodId, name);
    if (!t) throw new Error(`ERROR: Could not resolve required ${name} from the template override stack for /Methods/${methodId}/templates`);
    return JSON.stringify({ TEMPLATE_NAME: name, TEMPLATE_CONTENT: t.content });
  }
  const f = await resolveFeature(input.feature, ctx);
  let out: object;
  switch (script) {
    case "check-prerequisites":
      out = await checkPrerequisites(f, o, ctx);
      break;
    case "setup-plan":
      out = await setupPlan(f, ctx);
      break;
    case "setup-tasks":
      out = await setupTasks(f, ctx);
      break;
  }
  return JSON.stringify(out);
}
