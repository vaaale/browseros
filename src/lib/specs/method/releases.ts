import "server-only";
import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { orAbsent, pathExists } from "@/os/path-exists";
import { logger } from "@/lib/logging";
import { getMethod, methodPackRoot, methodReleasePack } from "./registry";
import { methodSource, type MethodSourceContext } from "./sources";
import { upstreamFetch, type UpstreamFetch, type UpstreamOrigin } from "./upstream-fetch";
import { declaredPath, methodDir } from "./pack-path";

// A method pack's upstream RELEASES (074): staged, validated, activated and
// rolled back in BOS's own data — `data/method-releases/<pack>/` — and never in
// the pack, which stays exactly as its marketplace shipped it. A release
// replaces the pack's upstream CONTENT (`skills/`, `runtime/`, …); the pack's
// adapter (its descriptor, its own skills, its plugin) keeps coming from the
// pack. A method reads its content from the active release first and the pack
// second (`methodContentRoots`).
//
//   <pack>/active.json            { active, previous? }
//   <pack>/staged.json            { version, report } — at most one staged
//   <pack>/.staging-<version>/    the staged release
//   <pack>/<version>/             an activated release (active + previous kept)
//   <release>/.bos-release.json   { version, upstream, digest } — what was
//                                 fetched, pinned how, and what was trusted

const COMPONENT = "method.releases";

export interface ReleaseReport {
  version: string;
  valid: boolean;
  problems: string[];
  skills: { added: string[]; removed: string[]; total: number };
  /** Runtime files that differ from what is active — code agents will run. */
  scripts: { changed: string[]; added: string[]; removed: string[] };
  /** Skill files that differ from what is active, by content hash — the
   *  instructions agents will follow (S4). Paths relative to `skills/`. */
  skillFiles: { changed: string[]; added: string[]; removed: string[] };
  /** sha256 over every file of the staged `skills/` and `runtime/` (path and
   *  content hash, sorted) — what "Trust and activate" trusts. */
  digest: { skills: string; runtime: string };
  /** What the source fetched, and how each was pinned: an npm package's
   *  verified integrity, a tag's commit, an asset's sha256 (upstream-fetch.ts).
   *  A report without it was staged before BOS recorded this, and does not
   *  activate. */
  upstream: UpstreamOrigin[];
  notes: string[];
}

export interface ReleaseStatus {
  pack: string;
  active?: string;
  previous?: string;
  staged?: ReleaseReport;
  /** Whether a source is registered at all. A pack's plugin registers one;
   *  BOS core registers spec-kit's (090). A pack with none does not update. */
  updatable: boolean;
}

const releasesDir = (pack: string) => methodDir(path.join(dataDir(), "method-releases"), pack);
const stagingDir = (pack: string, version: string) => path.join(releasesDir(pack), `.staging-${version}`);
const safeVersion = (v: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(v)) throw new Error(`not a release version: ${JSON.stringify(v)}`);
  return v;
};

interface ActiveFile { active?: string; previous?: string }

async function readActive(pack: string): Promise<ActiveFile> {
  const file = path.join(releasesDir(pack), "active.json");
  const raw = (await readJsonFile(file)) as ActiveFile | undefined;
  return raw ?? {};
}

async function readStaged(pack: string): Promise<ReleaseReport | undefined> {
  const raw = (await readJsonFile(path.join(releasesDir(pack), "staged.json"))) as { report?: ReleaseReport } | undefined;
  return raw?.report;
}

/** The active release's root for a method's pack (its source pack's, for a
 *  fork or a flavor), or undefined. */
export async function activeReleaseRoot(methodId: string): Promise<string | undefined> {
  const pack = methodReleasePack(methodId);
  const { active } = await readActive(pack);
  if (!active) return undefined;
  const root = path.join(releasesDir(pack), active);
  return (await pathExists(root)) ? root : undefined;
}

/** Where a method's content is read from, in order: its active release, then
 *  its pack. A method sits in a release where it sits in its pack: a fork at
 *  the release's root, a flavor (091) at `flavors/<id>/` of it. */
export async function methodContentRoots(methodId: string): Promise<string[]> {
  const pack = methodPackRoot(methodId);
  const release = await activeReleaseRoot(methodId);
  const sourcePack = methodPackRoot(methodReleasePack(methodId));
  const within = pack && sourcePack ? path.relative(sourcePack, pack) : "";
  const inRelease = release && !within.startsWith("..") && !path.isAbsolute(within) ? path.join(release, within) : undefined;
  return [inRelease, pack].filter((r): r is string => !!r);
}

/** The layers of a method's templates mount (`/Methods/<id>/templates`), first
 *  wins per file: its `templates` in each content root. A FLAVOR's templates
 *  stand in for its method's project runtime (spec-kit · BOS's skills read
 *  `.specify/` there, 091), so its method's runtime lies under them — the
 *  flavor's files replace upstream's as a preset's do. */
export async function methodTemplateRoots(methodId: string): Promise<string[]> {
  const method = getMethod(methodId);
  if (!method?.templates) return [];
  // Each through the jail: `templates` may be a link out of the pack, and the
  // mount would serve wherever it leads.
  const own = await Promise.all((await methodContentRoots(methodId)).map((r) => declaredPath(r, method.templates!, "templates")));
  const of = method.flavor ? getMethod(method.flavor.of) : undefined;
  if (!of?.projectRuntime) return own;
  const runtime = await Promise.all((await methodContentRoots(of.id)).map((r) => declaredPath(r, of.projectRuntime!.from, "projectRuntime.from")));
  return [...own, ...runtime];
}

/** A method id a caller named that no method is registered under. */
export class UnknownMethodError extends Error {
  constructor(readonly methodId: string) {
    super(`No installed method ${JSON.stringify(methodId)}.`);
  }
}

/** The pack whose releases `methodId` reads — for a method that IS registered,
 *  in this module instance (the built-in and installed packs registered first,
 *  as every method route does). Refused otherwise, BEFORE any path is built: a
 *  `pack` of `../../x` once had `discard` delete, and `rollback` rewrite, files
 *  under `data/../x` (S5). The route and `methods_update` both come here. */
async function registeredReleasePack(methodId: string): Promise<string> {
  const { registeredMethod } = await import("./install");
  if (!(await registeredMethod(methodId))) throw new UnknownMethodError(methodId);
  return methodReleasePack(methodId);
}

/** A method's release status — refused for an id no method is registered under. */
export async function releaseStatus(methodId: string): Promise<ReleaseStatus> {
  return releaseStatusOf(await registeredReleasePack(methodId));
}

async function releaseStatusOf(pack: string): Promise<ReleaseStatus> {
  const { active, previous } = await readActive(pack);
  const staged = await readStaged(pack);
  return { pack, updatable: !!methodSource(pack), ...(active ? { active } : {}), ...(previous ? { previous } : {}), ...(staged ? { staged } : {}) };
}

function sourceOf(pack: string) {
  const source = methodSource(pack);
  const label = getMethod(pack)?.label ?? pack;
  if (!source) throw new Error(`${label} does not update from upstream: its pack registers no source.`);
  return source;
}

async function sourceContext(pack: string, fetch: UpstreamFetch): Promise<MethodSourceContext> {
  const current = await activeReleaseRoot(pack);
  return {
    fetch,
    ...(current ? { currentRoot: current } : {}),
  };
}

export async function checkRelease(pack: string): Promise<{ latest: string; active?: string; notes: string[] }> {
  const source = sourceOf(pack);
  const work = path.join(releasesDir(pack), `.check-${process.pid}-${Date.now()}`);
  try {
    const r = await source.check(await sourceContext(pack, upstreamFetch(work)));
    const { active } = await readActive(pack);
    return { latest: r.latest, ...(active ? { active } : {}), notes: r.notes ?? [] };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

async function dirNames(dir: string): Promise<string[]> {
  const entries = (await orAbsent(fs.readdir(dir, { withFileTypes: true }))) ?? [];
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
}

async function fileHashes(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (d: string) => {
    for (const e of (await orAbsent(fs.readdir(d, { withFileTypes: true }))) ?? []) {
      if (e.name === "__pycache__") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out.set(path.relative(dir, p), createHash("sha256").update(await fs.readFile(p)).digest("hex"));
    }
  };
  await walk(dir);
  return out;
}

/** sha256 over a tree's (path, content hash) list, sorted. */
function treeDigest(hashes: Map<string, string>): string {
  const h = createHash("sha256");
  for (const [file, hash] of [...hashes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) h.update(`${file}\0${hash}\n`);
  return h.digest("hex");
}

/** What changed between two trees' hashes. */
function hashDiff(before: Map<string, string>, after: Map<string, string>): { changed: string[]; added: string[]; removed: string[] } {
  return {
    changed: [...after.keys()].filter((f) => before.has(f) && before.get(f) !== after.get(f)).sort(),
    added: [...after.keys()].filter((f) => !before.has(f)).sort(),
    removed: [...before.keys()].filter((f) => !after.has(f)).sort(),
  };
}

/** Everything in a staged release that is neither a directory nor a regular
 *  file — a symbolic link above all, which skill reads, the templates mount
 *  and run_command's staging would follow out of the release. A release holds
 *  files and directories only (S4); the fetcher never creates a link, so one
 *  here was made by the source. */
async function nonRegularEntries(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of (await orAbsent(fs.readdir(d, { withFileTypes: true }))) ?? []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!e.isFile()) out.push(`${path.relative(root, p)} (${e.isSymbolicLink() ? "a symbolic link" : "not a file"})`);
    }
  };
  await walk(root);
  return out.sort();
}

/** Validate `staged` against what it would replace and what the method needs. */
async function validate(pack: string, version: string, staged: string, notes: string[], upstream: UpstreamOrigin[]): Promise<ReleaseReport> {
  const problems: string[] = [];
  for (const entry of await nonRegularEntries(staged)) {
    problems.push(`The release holds ${entry}; a release holds files and directories only.`);
  }
  const current = (await activeReleaseRoot(pack)) ?? methodPackRoot(pack);
  const packRoot = methodPackRoot(pack);
  const newSkills = await dirNames(path.join(staged, "skills"));
  const oldSkills = current ? await dirNames(path.join(current, "skills")) : [];
  if (!newSkills.length) problems.push("The release has no skills.");
  const packSkills = packRoot ? await dirNames(path.join(packRoot, "skills")) : [];
  for (const phase of getMethod(pack)?.phases ?? []) {
    for (const id of phase.skills ?? []) {
      if (!newSkills.includes(id) && !packSkills.includes(id)) problems.push(`Phase "${phase.id}" runs skill "${id}", which neither the release nor the pack provides.`);
    }
  }
  const before = current ? await fileHashes(path.join(current, "runtime")) : new Map<string, string>();
  const after = await fileHashes(path.join(staged, "runtime"));
  const skillsBefore = current ? await fileHashes(path.join(current, "skills")) : new Map<string, string>();
  const skillsAfter = await fileHashes(path.join(staged, "skills"));
  // A skill is read from the first content root holding its folder — the
  // release, then the pack — so a file of a skill the release does NOT ship
  // is still the pack's, and not lost.
  const packSkillFiles = packRoot ? await fileHashes(path.join(packRoot, "skills")) : new Map<string, string>();
  const skillFiles = hashDiff(skillsBefore, skillsAfter);
  skillFiles.removed = skillFiles.removed.filter((f) => newSkills.includes(f.split("/")[0]) || !packSkillFiles.has(f));
  return {
    version,
    valid: problems.length === 0,
    problems,
    // Removed = what the user would LOSE: a skill neither the new release nor
    // the pack provides. The pack's own skills stay (content roots are the
    // release, then the pack), so a release that does not ship them removes
    // nothing — spec-kit's adapter was reported "removed" on every stage.
    skills: {
      added: newSkills.filter((s) => !oldSkills.includes(s)),
      removed: oldSkills.filter((s) => !newSkills.includes(s) && !packSkills.includes(s)),
      total: newSkills.length,
    },
    scripts: hashDiff(before, after),
    skillFiles,
    digest: { skills: treeDigest(skillsAfter), runtime: treeDigest(after) },
    upstream,
    notes,
  };
}

/** Fetch `version` (default: the source's latest) into the staging area and
 *  validate it. One release is staged at a time; a new stage replaces it. */
export async function stageRelease(pack: string, version?: string): Promise<ReleaseReport> {
  const source = sourceOf(pack);
  const dir = releasesDir(pack);
  await fs.mkdir(dir, { recursive: true });
  const work = path.join(dir, `.fetch-${process.pid}-${Date.now()}`);
  try {
    const fetcher = upstreamFetch(work);
    const ctx = await sourceContext(pack, fetcher);
    const v = safeVersion(version ?? (await source.check(ctx)).latest);
    await discardStagedRelease(pack);
    const out = stagingDir(pack, v);
    await fs.mkdir(out, { recursive: true });
    const { notes = [] } = await source.stage({ ...ctx, version: v, outDir: out });
    const report = await validate(pack, v, out, notes, fetcher.origins());
    // The record travels WITH the release: what was fetched, pinned how, and
    // the digest the user trusted at activation.
    await writeFileAtomic(path.join(out, ".bos-release.json"), JSON.stringify({ version: v, upstream: report.upstream, digest: report.digest }, null, 2) + "\n");
    await writeFileAtomic(path.join(dir, "staged.json"), JSON.stringify({ version: v, report }, null, 2) + "\n");
    logger().info(COMPONENT, "release.staged", { pack, version: v, valid: report.valid, problems: report.problems });
    return report;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/** Make the staged `version` the method's content: one atomic pointer write. */
export async function activateRelease(pack: string, version: string, branch?: string): Promise<{ notRefreshed: { store: string; project?: string; why: string }[] }> {
  const v = safeVersion(version);
  const staged = await readStaged(pack);
  if (!staged || staged.version !== v) throw new Error(`Release ${v} of ${pack} is not staged; stage it first.`);
  // Staged before BOS verified and recorded what it fetched (S4): nothing
  // says what this is, so it is not trusted — staging again verifies it.
  if (!Array.isArray(staged.upstream)) throw new Error(`Release ${v} of ${pack} was staged before BOS verified what it fetched; stage it again.`);
  if (!staged.valid) throw new Error(`Release ${v} of ${pack} does not validate: ${staged.problems.join(" ")}`);
  const dir = releasesDir(pack);
  const target = path.join(dir, v);
  await fs.rm(target, { recursive: true, force: true });
  await fs.rename(stagingDir(pack, v), target);
  const { active } = await readActive(pack);
  await writeFileAtomic(path.join(dir, "active.json"), JSON.stringify({ active: v, ...(active && active !== v ? { previous: active } : {}) }, null, 2) + "\n");
  await fs.rm(path.join(dir, "staged.json"), { force: true });
  await pruneReleases(pack);
  logger().info(COMPONENT, "release.activated", { pack, version: v, previous: active });
  // The new scripts and config reach every home that has the runtime (075),
  // on `branch` and through the store's gate (079); a home the gate refuses is
  // returned, not written — its scripts stay at the old release until a
  // refresh on a feature branch.
  const { refreshProjectRuntimes } = await import("./project-runtime");
  const { skipped } = await refreshProjectRuntimes(pack, branch);
  return { notRefreshed: skipped.map((x) => ({ ...x.home, why: x.why })) };
}

/** Return to the previous release. */
export async function rollbackRelease(pack: string): Promise<void> {
  const { active, previous } = await readActive(pack);
  if (!previous) throw new Error(`${pack} has no previous release to roll back to.`);
  await writeFileAtomic(path.join(releasesDir(pack), "active.json"), JSON.stringify({ active: previous, ...(active ? { previous: active } : {}) }, null, 2) + "\n");
  logger().info(COMPONENT, "release.rolled-back", { pack, from: active, to: previous });
}

/** Remove a staged release, if there is one. */
export async function discardStagedRelease(pack: string): Promise<void> {
  const dir = releasesDir(pack);
  for (const name of (await orAbsent(fs.readdir(dir))) ?? []) {
    if (name.startsWith(".staging-")) await fs.rm(path.join(dir, name), { recursive: true, force: true });
  }
  await fs.rm(path.join(dir, "staged.json"), { force: true });
}

/** Keep the active and previous releases; remove older ones. */
async function pruneReleases(pack: string): Promise<void> {
  const { active, previous } = await readActive(pack);
  const dir = releasesDir(pack);
  for (const e of (await orAbsent(fs.readdir(dir, { withFileTypes: true }))) ?? []) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if (e.name !== active && e.name !== previous) await fs.rm(path.join(dir, e.name), { recursive: true, force: true });
  }
}

export const RELEASE_OPS = ["check", "stage", "activate", "rollback", "discard"] as const;
export type ReleaseOp = (typeof RELEASE_OPS)[number];
/** The ops that change what the method's agents follow and run — the user's
 *  trust decision: only the route the Updates panel calls runs them, never
 *  the agent tool `methods_update`. */
export const USER_RELEASE_OPS = ["activate", "rollback", "discard"] as const satisfies readonly ReleaseOp[];

/** One operation, by name — the route's and `methods_update`'s single entry. */
export async function releaseOp(methodId: string, op: ReleaseOp, version?: string, branch?: string): Promise<unknown> {
  // A fork reads its source pack's releases: report (and act on) those.
  const pack = await registeredReleasePack(methodId);
  switch (op) {
    case "check":
      return checkRelease(pack);
    case "stage":
      return stageRelease(pack, version);
    case "activate": {
      const v = version ?? (await readStaged(pack))?.version;
      if (!v) throw new Error(`Nothing of ${pack} is staged to activate.`);
      const { notRefreshed } = await activateRelease(pack, v, branch);
      return { ...(await releaseStatusOf(pack)), ...(notRefreshed.length ? { notRefreshed } : {}) };
    }
    case "rollback":
      await rollbackRelease(pack);
      return releaseStatusOf(pack);
    case "discard":
      await discardStagedRelease(pack);
      return releaseStatusOf(pack);
  }
}
