import "server-only";
import path from "path";
import { itemConfigDir } from "@/system/items/installed";
import { readJsonFile } from "@/os/json-file";
import { writeFileAtomic } from "@/os/atomic-write";
import { promises as fs } from "fs";
import { methodSource, type SetupAnswers, type SetupQuestion } from "./sources";

// A method's SETUP (075 FR-006): the install questions its modules ask, and the
// answers — stored in BOS (`data/system/config/<pack>/setup.json`), rendered by
// the pack into the method's own config wherever its project runtime is
// installed. BOS owns the form, the storage and WHEN rendering happens; the
// pack owns the questions (it can read its modules' definitions) and the files.
// A fork's setup is its base pack's, which is what its runs read (076 FR-006).

export interface MethodSetup {
  pack: string;
  modules: { code: string; label?: string; questions: SetupQuestion[] }[];
  answers: SetupAnswers;
  /** Every home the method governs (079: a `user-specs` Project, a registered
   *  repository, an item), with whether its runtime is installed and whether
   *  the branch asked about may write it. */
  homes: { store: string; project?: string; projectRoot: string; installed: boolean; writable: boolean; blocked?: string }[];
  /** Whether the method installs anything into a project at all (081 D6) —
   *  without one, Setup offers no install. */
  runtime: boolean;
  /** After a save: homes with the runtime that could not be refreshed on this
   *  branch, with why — their config is not yet current. */
  notRefreshed?: { store: string; project?: string; why: string }[];
}

const setupFile = (pack: string) => path.join(itemConfigDir(pack), "setup.json");

/** The stored answers; none yet is empty. A damaged file throws, naming it. */
export async function readSetupAnswers(pack: string): Promise<SetupAnswers> {
  const file = setupFile(pack);
  const raw = (await readJsonFile(file, `method setup ${file}`)) as Partial<SetupAnswers> | undefined;
  if (raw === undefined) return { team: {}, user: {} };
  if (!raw || typeof raw !== "object" || typeof raw.team !== "object" || typeof raw.user !== "object") {
    throw new Error(`${file} is damaged: expected { "team": {…}, "user": {…} }`);
  }
  return { team: raw.team ?? {}, user: raw.user ?? {} };
}

/** Is `raw` a well-formed answer set? */
export function isSetupAnswers(raw: unknown): raw is SetupAnswers {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const { team, user } = raw as Record<string, unknown>;
  const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  return isObj(team) && isObj(user);
}

export async function getSetup(methodId: string, branch?: string): Promise<MethodSetup> {
  const { methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const { methodContentRoots } = await import("./releases");
  const { homesGovernedBy, projectRuntimeStatus } = await import("./project-runtime");
  const source = methodSource(pack);
  const roots = await methodContentRoots(pack);
  const modules = source?.setup ? (await source.setup({ roots })).modules : [];
  const homes: MethodSetup["homes"] = [];
  for (const ref of await homesGovernedBy(pack, branch)) {
    const st = await projectRuntimeStatus(ref, branch);
    homes.push({ ...ref, projectRoot: st.projectRoot, installed: !!st.spec && !st.missing, writable: st.writable, ...(st.blocked ? { blocked: st.blocked } : {}) });
  }
  const { getMethod } = await import("./registry");
  return { pack, modules, answers: await readSetupAnswers(pack), homes, runtime: !!getMethod(pack)?.projectRuntime };
}

/** Store the answers, then refresh every home where the runtime is installed,
 *  on `branch` (079: through the store's gate). */
export async function saveSetup(methodId: string, answers: SetupAnswers, branch?: string): Promise<MethodSetup> {
  if (!isSetupAnswers(answers)) throw new Error("answers must be { team: {…}, user: {…} }");
  const { methodReleasePack } = await import("./registry");
  const pack = methodReleasePack(methodId);
  const file = setupFile(pack);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(answers, null, 2) + "\n");
  const { refreshProjectRuntimes } = await import("./project-runtime");
  const { skipped } = await refreshProjectRuntimes(pack, branch);
  const setup = await getSetup(pack, branch);
  return skipped.length ? { ...setup, notRefreshed: skipped.map((x) => ({ ...x.home, why: x.why })) } : setup;
}
