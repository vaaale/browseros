import "server-only";
import { logger } from "@/lib/logging";
import { getAgent } from "@/lib/agent/subagents/store";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { getConversationWorkContext, type WorkContext } from "@/lib/agent/work-context";
import { getMethod, listMethods } from "@/lib/specs/method/registry";
import { getSkill, type Skill } from "./store";
import { listMethodSkills, methodSkill, methodSkillRoots } from "./method-skills";

// THE ONE SELECTION of a run's method libraries (073 FR-006) — the counterpart
// of `selectRunHooks` (057): every run kind (chat, delegation, headless) asks
// here which methods' skills it has, and the prompt's methods block, the skill
// tools and `run_command skill=` all read the same answer.
//
// A method applies to a run when
//   - the conversation's WORK CONTEXT is a store or Project the method governs
//     (`methodForStore`, with the conversation's active feature branch), or
//   - the agent names it in `methods:` (072's rule: it has what it names), or
//   - the agent is the method's own (a pack's agent always has its pack).

export interface RunMethod {
  id: string;
  label: string;
  /** The method's entry skill — its driver. */
  entry?: string;
  why: { kind: "governs"; store: string; project?: string } | { kind: "agent" };
  skills: Skill[];
  /** `{project-root}` for the work, when the method governs it and declares a
   *  runtime (079): where the scripts run, and whether the store's gate lets
   *  them write there on the conversation's branch. */
  projectRoot?: RunProjectRoot;
  /** The method's own programs (082), found in its active release or pack —
   *  or, when it declares some and none is there yet, `dir` undefined. */
  tools?: RunMethodTools;
}

export interface RunMethodTools {
  /** The directory on PATH; undefined when the method has none yet, or its
   *  tools are withheld. */
  dir?: string;
  /** Its executables, by name. */
  names: string[];
  env: Record<string, string>;
  /** Why its tools are withheld from run_command (S3): an env that would
   *  hijack other programs, or a directory PATH cannot hold. Stated in the
   *  Methods block; nothing of the method's is mounted, put on PATH or
   *  exported. */
  withheld?: string;
}

/** Where a method's declared tools are, over its content roots (active release
 *  first, then the pack); undefined when it declares none. */
async function methodTools(id: string): Promise<RunMethodTools | undefined> {
  const d = getMethod(id);
  if (!d?.tools) return undefined;
  const { methodContentRoots } = await import("@/lib/specs/method/releases");
  const { promises: fs } = await import("fs");
  const path = await import("path");
  const { orAbsent } = await import("@/os/path-exists");
  const { envRefusals, pathEntryRefusal } = await import("@/lib/system/shell-export");
  const env = d.tools.env ?? {};
  // Inside its content root, always: the directory is mounted into the sandbox.
  if (path.isAbsolute(d.tools.dir) || d.tools.dir.split(/[\\/]/).includes("..")) {
    throw new Error(`Method "${id}" declares tools.dir "${d.tools.dir}", which leaves its content root.`);
  }
  // An env that would take over other programs withholds the method's tools
  // whole — never exported in part, which would run the tools in an
  // environment their pack did not declare (src/lib/system/shell-export.ts).
  const refused = envRefusals(env);
  if (refused.length) return withheld(id, `its env declares ${refused.join(", ")}, which BOS never exports`);
  for (const root of await methodContentRoots(id)) {
    const dir = path.join(root, d.tools.dir);
    const entries = await orAbsent(fs.readdir(dir, { withFileTypes: true }));
    if (!entries) continue;
    const unholdable = pathEntryRefusal(dir);
    if (unholdable) return withheld(id, unholdable);
    return { dir, names: entries.filter((e) => e.isFile()).map((e) => e.name).sort(), env };
  }
  return { names: [], env };
}

/** A method's tools withheld from every run, and why — logged (the pack's
 *  author or the user must change it) and returned for the Methods block. */
function withheld(id: string, why: string): RunMethodTools {
  logger().warn("skills", `method "${id}"'s tools are withheld from run_command: ${why}`, { id });
  return { names: [], env: {}, withheld: why };
}

/** The tool directories and env for a run (082): every method applying to it
 *  that has its tools present and not withheld. `run_command` mounts these
 *  read-only, APPENDS them to PATH and exports the env. */
export async function runMethodTools(who: RunWho): Promise<{ dirs: string[]; env: Record<string, string> }> {
  const out = { dirs: [] as string[], env: {} as Record<string, string> };
  for (const m of await selectRunSkills(who)) {
    if (!m.tools?.dir) continue;
    out.dirs.push(m.tools.dir);
    Object.assign(out.env, m.tools.env);
  }
  return out;
}

export interface RunProjectRoot {
  path: string;
  writable: boolean;
  /** The store's gate's reason when it is read-only. */
  why?: string;
  /** Whether the method's runtime directory is there yet. */
  installed: boolean;
  /** Why there is no `{project-root}` here (e.g. "choose a Project"). */
  blocked?: string;
}

/** THE answer to "where does this conversation's work run its method's
 *  scripts" (079): its work context's home, on its active branch. Undefined
 *  when there is no work context or its method declares no runtime.
 *  `run_command` mounts it; the methods block states it. */
export async function runProjectRoot(conversationId?: string): Promise<RunProjectRoot | undefined> {
  const id = conversationId?.trim();
  if (!id) return undefined;
  const ctx = await getConversationWorkContext(id);
  if (!ctx) return undefined;
  const branch = await getConversationActiveFeatureBranch(id);
  const { projectRuntimeStatus } = await import("@/lib/specs/method/project-runtime");
  const { MethodNotInstalledError } = await import("@/lib/specs/method/resolve");
  let st;
  try {
    st = await projectRuntimeStatus({ store: ctx.store, ...(ctx.project ? { project: ctx.project } : {}) }, branch);
  } catch (err) {
    // Bound to a method that is not installed: no runtime to reach (the
    // methods block already says the method is missing).
    if (err instanceof MethodNotInstalledError) return undefined;
    throw err;
  }
  if (!st.spec) return undefined;
  if (st.blocked) return { path: "", writable: false, installed: false, blocked: st.blocked };
  return { path: st.projectRoot, writable: st.writable, ...(st.why ? { why: st.why } : {}), installed: !st.missing };
}

export interface RunWho {
  agentId: string;
  conversationId?: string;
  /** A headless run's id: an ephemeral agent is not persisted, and is found as
   *  the run's in-memory agent — the MCP gateway's own resolution. */
  runId?: string;
}

async function agentOf(who: RunWho) {
  const persisted = await getAgent(who.agentId);
  if (persisted) return persisted;
  const { getInRunAgent } = await import("@/lib/agent/subagents/in-run-agents");
  const inRun = who.runId ? getInRunAgent(who.runId) : undefined;
  return inRun?.id === who.agentId ? inRun : undefined;
}

async function governingMethod(ctx: WorkContext, conversationId: string): Promise<string | undefined> {
  const { methodForStore } = await import("@/lib/specs/pipeline");
  const { MethodNotInstalledError } = await import("@/lib/specs/method/resolve");
  const branch = await getConversationActiveFeatureBranch(conversationId);
  try {
    return (await methodForStore(ctx.store, ctx.project, branch)).id;
  } catch (err) {
    // A store bound to a method that is not installed: the run has no method
    // from it (its preflight already reports the missing pack). Anything else
    // is a failure, and propagates.
    if (!(err instanceof MethodNotInstalledError)) throw err;
    logger().warn("skills", `the work context ${ctx.store}${ctx.project ? `/${ctx.project}` : ""} is bound to a method that is not installed`, { error: err.message });
    return undefined;
  }
}

export async function selectRunSkills(who: RunWho): Promise<RunMethod[]> {
  const out: RunMethod[] = [];
  const add = async (id: string, why: RunMethod["why"]) => {
    if (out.some((m) => m.id === id)) return;
    const d = getMethod(id);
    if (!d || !(await methodSkillRoots(id)).length) {
      logger().warn("skills", `method "${id}" applies to this run but is not installed with a source root; its skills are unavailable`, { id });
      return;
    }
    const tools = await methodTools(id);
    out.push({ id, label: d.label, ...(d.driverSkill ? { entry: d.driverSkill } : {}), why, skills: await listMethodSkills(id), ...(tools ? { tools } : {}) });
  };

  const conversationId = who.conversationId?.trim();
  if (conversationId) {
    const ctx = await getConversationWorkContext(conversationId);
    if (ctx) {
      const id = await governingMethod(ctx, conversationId);
      if (id) {
        await add(id, { kind: "governs", store: ctx.store, ...(ctx.project ? { project: ctx.project } : {}) });
        const root = await runProjectRoot(conversationId);
        const governed = out.find((m) => m.id === id);
        if (root && governed) governed.projectRoot = root;
      }
    }
  }
  // A caller with no agent (a route, a test harness) has only the work context.
  const agent = who.agentId ? await agentOf(who) : undefined;
  if (agent?.packId) await add(agent.packId, { kind: "agent" });
  for (const id of agent?.methods ?? []) await add(id, { kind: "agent" });
  return out;
}

export type ResolvedRunSkill = { skill: Skill; dir?: string; method?: string } | { refused: string };

/** Resolve a skill for a run (073 FR-007): the run's methods first — a method
 *  is authoritative for its own pipeline — then the library. A skill that only
 *  a method OUTSIDE the run ships is refused, saying how to reach it.
 *  Undefined: no such skill anywhere. */
export async function resolveRunSkill(idOrName: string, who: RunWho): Promise<ResolvedRunSkill | undefined> {
  const methods = await selectRunSkills(who);
  for (const m of methods) {
    const hit = await methodSkill(m.id, idOrName);
    if (hit) return { skill: hit.skill, dir: hit.dir, method: m.id };
  }
  const library = await getSkill(idOrName);
  if (library) return { skill: library };
  for (const d of listMethods()) {
    if (methods.some((m) => m.id === d.id)) continue;
    if (await methodSkill(d.id, idOrName, false)) {
      return {
        refused:
          `Skill "${idOrName}" belongs to the method ${d.label} ("${d.id}"), which this run is not working in. ` +
          `To use it, work in a store or Project bound to ${d.label} (workspace_select), or enable ${d.label} under the agent's Methods in Settings → Agents.`,
      };
    }
  }
  return undefined;
}

/** The "## Methods" prompt block (073 FR-008): one line per method — never one
 *  per skill — saying why it applies and where to start. "" when none apply. */
export function buildMethodsBlock(methods: RunMethod[]): string {
  if (!methods.length) return "";
  const lines = methods.map((m) => {
    const why = m.why.kind === "governs" ? `governs ${m.why.store}${m.why.project ? `/${m.why.project}` : ""}` : "enabled for you";
    const entry = m.entry ? ` Start with its skill \`${m.entry}\`.` : "";
    return `- ${m.label} ("${m.id}") — ${why}; ${m.skills.length} skill${m.skills.length === 1 ? "" : "s"}.${entry}${projectRootLine(m.projectRoot)}${toolsLine(m)}`;
  });
  return `\n\n## Methods\nThe work here follows a method. Its skills load with skill_load like any other skill (skill_list lists them); follow the method's own entry skill rather than reconstructing its pipeline.\n${lines.join("\n")}`;
}

/** Where the method's scripts run, for the methods block (079 FR-007). */
function projectRootLine(root?: RunProjectRoot): string {
  if (!root) return "";
  if (root.blocked) return ` Its {project-root} is not available here: ${root.blocked}`;
  const access = root.writable
    ? "read-write"
    : `read-only — ${root.why ?? "the store cannot be written on this branch"}`;
  const installed = root.installed ? "" : " Its runtime is not installed there yet (methods_project_runtime).";
  return ` {project-root} for this work is ${root.path} (${access}); run its scripts there with run_command.${installed}`;
}

/** The method's own programs, for the methods block (082 FR-003). */
function toolsLine(m: RunMethod): string {
  if (!m.tools) return "";
  if (m.tools.withheld) return ` Its tools are withheld from run_command: ${m.tools.withheld}.`;
  if (!m.tools.dir) {
    return ` Its CLI is not available yet: activate a release in Build Studio → Workflows → ${m.label} → Updates.`;
  }
  const names = m.tools.names.map((n) => `\`${n}\``).join(", ");
  return ` Its tools ${names} are on PATH in run_command.`;
}
