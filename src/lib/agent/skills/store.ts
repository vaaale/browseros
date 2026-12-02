import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { fsErrorAt } from "@/os/fs-error";
import { orAbsent, pathExists } from "@/os/path-exists";
import { logger } from "@/lib/logging";
import { parseFrontmatter, buildFrontmatter, asString } from "@/lib/agent/subagents/markdown";
import { reconcileInstalledItemAssets } from "@/system/marketplace/install/bundledAssets";
import { archiveSeededDir, decideSeedAction, readSeedStamp, seedRev, writeSeedStamp } from "@/lib/agent/seed-sync";

/** Resolved per call, NOT captured at module scope — `dataDir()` is env-driven
 *  and changes at runtime (branch clone, per-user container). */
function skillsDir(): string {
  return path.join(dataDir(), "skills");
}
// Root of the seed directory. Each subfolder contains a SKILL.md (+ optional
// scripts/, references/) copied into data/skills/ on first install (additive —
// never overwrites edits or later user/agent-created skills of the same id).
// Mirrors subagents/store.ts's SEED_DIR pattern for agents.
const SEED_DIR = path.join(process.cwd(), "seed", "skills");
const SKILL_FILE = "SKILL.md";
const SCRIPTS_DIR = "scripts";
const REFERENCES_DIR = "references";

export interface SkillAsset {
  /** A bare file name for `scripts`/`references`; a RELATIVE PATH for `files`
   *  (e.g. `assets/prd-template.md`). */
  name: string;
  content: string;
}

/**
 * Everything else in the skill directory (048 FR-024).
 *
 * `scripts/` and `references/` were the only two subdirectories this MODEL knew,
 * and a third framework immediately needed six more: BMAD's 30 skills use
 * `assets/` (26 template files), `review-prompts/`, `steps/`, `templates/`,
 * `agents/`, a root `customize.toml` on 27 of them, and loose root files like
 * `workflow.md`.
 *
 * **What was and was not broken, because the first version of this comment got
 * it wrong.** Installing a pack was always fine: `copyAsset` does a recursive
 * `fs.cp` into `data/skills/<id>`, and `listSkillFiles`/`readSkillFile` walk
 * whatever is there — so an agent could always READ a template. The gap was in
 * the object model around it:
 *
 *   - `getSkill()` reported a skill as SKILL.md + scripts + references, so every
 *     consumer reasoning about "what is in this skill" saw a partial answer;
 *   - `skillRevParts` hashed only those, so a change confined to a template did
 *     not count as a change;
 *   - `seedFromDiskPath` — BOS's own `seed/skills/` reconciliation — carried only
 *     those, so a BMAD-shaped skill shipped in-tree would arrive truncated.
 *
 * The fix is not to add "assets" to the list, which would carry the templates and
 * silently drop the other five kinds — the allowlist failure this codebase
 * produced twice in one day (a store manifest losing `workflow`, and a pack
 * declaring a templates dir nobody checked). The rule is inverted: carry the
 * directory as it IS, and let a pack organise itself however it likes.
 *
 * Text only, like `scripts`/`references` before it — every asset the three
 * shipped packs use is `.md`, `.csv`, `.html`, `.json` or `.toml`. A binary
 * asset would need base64 and there is nothing to justify it yet.
 */
const CARRIED_SUBDIRS = new Set([SCRIPTS_DIR, REFERENCES_DIR]);
const SKIP_DIRS = new Set(["__pycache__", "node_modules", ".git"]);

export interface Skill {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
  content: string;
  /** Reflective-optimizer score; higher = better-performing. */
  score?: number;
  /** Optional helper scripts attached to the skill. */
  scripts?: SkillAsset[];
  /** Optional reference documents attached to the skill. */
  references?: SkillAsset[];
  /** Every OTHER file in the skill directory, keyed by relative path — a pack's
   *  own layout, carried verbatim rather than matched against a list of
   *  directory names BOS happens to know (048 FR-024). */
  files?: SkillAsset[];
  /** Provenance — governs the Curator lifecycle. Defaults to "agent". */
  createdBy?: "agent" | "user" | "seed";
  /** Pinned skills are exempt from Curator auto-archive/consolidation. */
  pinned?: boolean;
  /** True when `data/skills/<id>` is a SYMLINK into an installed item
   *  (`../system/<itemId>/…`). The content lives in the item's marketplace
   *  source, so every mutation here refuses — update or uninstall the item
   *  instead. Derived from the filesystem per read, never stored. */
  readOnly?: boolean;
  /** The installed item the symlink routes through, when it can be read off
   *  the link text. */
  sourceItemId?: string;
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `skill-${Date.now().toString(36)}`;
}

function safeAssetName(name: string): string {
  const base = path.basename(name).trim();
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\")) {
    throw new Error(`Invalid asset name: ${name}`);
  }
  return base;
}

/**
 * The bytes a skill is made of, for hashing. A skill isn't one file — its
 * references and scripts are as much a part of it as SKILL.md, and this
 * session's real case was a change confined entirely to a reference document
 * (`bos-domain/references/target-marketplace-item.md`), which a SKILL.md-only
 * hash would have missed. Names are included so adding or renaming an asset
 * counts as a change.
 */
function skillRevParts(skillMd: string, scripts: SkillAsset[], references: SkillAsset[], files: SkillAsset[] = []): string[] {
  const parts = [skillMd];
  // `files` is included for the same reason references were: this session's real
  // case was a change confined to one asset, and a hash that misses it means an
  // edited template never re-seeds — the skill looks current and is not.
  for (const [kind, assets] of [["scripts", scripts], ["references", references], ["files", files]] as const) {
    for (const a of [...assets].sort((x, y) => x.name.localeCompare(y.name))) {
      parts.push(`${kind}/${a.name}`, a.content);
    }
  }
  return parts;
}

/** Hash of the skill as it currently sits in data/skills/<id>/. */
async function liveSkillRev(dirPath: string): Promise<string | undefined> {
  const skillMd = await fs.readFile(path.join(dirPath, SKILL_FILE), "utf8").catch(() => null);
  if (skillMd === null) return undefined;
  return seedRev(
    skillRevParts(
      skillMd,
      await readAssetsDir(path.join(dirPath, SCRIPTS_DIR)),
      await readAssetsDir(path.join(dirPath, REFERENCES_DIR)),
      await readSkillFiles(dirPath),
    ),
  );
}

/**
 * Reconcile one seed skill into data/skills/: write it when absent, refresh it
 * when BOS's own copy is untouched and the seed has moved on, and never touch
 * one that was edited locally — `skill_improve`'s reflective optimizer rewrites
 * content and score in place, and that must always win over the shipped text.
 *
 * Unlike agents, a seeded skill is RE-SERIALIZED rather than copied verbatim
 * (`writeSkill` adds `created_by`, splits assets into subfolders), so the
 * revision is hashed over what BOS actually writes, not over the seed file.
 */
async function seedFromDiskPath(skillDir: string): Promise<void> {
  const skillFile = path.join(skillDir, SKILL_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(skillFile, "utf8");
  } catch {
    return;
  }
  const { meta, body } = parseFrontmatter(raw);
  const name = asString(meta.name) || path.basename(skillDir);
  const id = slugify(name);
  const dirPath = path.join(skillsDir(), id);
  // The legacy flat-file form (skillsDir()/id.md) is never reconciled — it predates
  // both the directory layout and the stamp, so it can only be treated as local.
  if (await pathExists(path.join(skillsDir(), `${id}.md`))) return;
  const scripts = await readAssetsDir(path.join(skillDir, SCRIPTS_DIR));
  const references = await readAssetsDir(path.join(skillDir, REFERENCES_DIR));
  const files = await readSkillFiles(skillDir);
  const skill: Skill = {
    id,
    name,
    description: asString(meta.description) || "",
    whenToUse: asString(meta.when_to_use),
    content: body,
    createdBy: "seed",
    pinned: asString(meta.pinned) === "true",
    scripts,
    references,
    files,
  };
  // Two distinct hashes (see seed-sync.ts): what the SEED holds, and what BOS
  // actually writes. They differ for every skill, because writeSkill
  // re-serializes the frontmatter rather than copying the seed file.
  const seedContentRev = seedRev(skillRevParts(raw, scripts, references, files));
  const action = decideSeedAction({
    inSeed: true,
    liveRev: await liveSkillRev(dirPath),
    stamp: await readSeedStamp(dirPath),
    seedRev: seedContentRev,
  });
  if (action !== "seed" && action !== "update") return;
  await writeSkill(skill);
  // Nothing rewrites a skill after this point (unlike agents), so the written
  // bytes can be hashed straight back.
  const live = await liveSkillRev(dirPath);
  if (live) await writeSeedStamp(dirPath, { seed: seedContentRev, live });
}

/**
 * Archive skills BOS seeded that the seed no longer ships. Same contract as the
 * agent side: only a stamped, unedited copy is ever moved, and an empty seed
 * listing is treated as "couldn't read it", never as "everything was deleted".
 */
async function archiveDroppedSeedSkills(seedIds: Set<string>): Promise<void> {
  if (seedIds.size === 0) return;
  const entries = await fs.readdir(skillsDir(), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (seedIds.has(entry.name)) continue;
    const dirPath = path.join(skillsDir(), entry.name);
    try {
      const action = decideSeedAction({
        inSeed: false,
        liveRev: await liveSkillRev(dirPath),
        stamp: await readSeedStamp(dirPath),
      });
      if (action === "archive") await archiveSeededDir(dirPath, ARCHIVE_DIR, entry.name);
    } catch (err) {
      leftAloneBySeeding(entry.name, err);
    }
  }
}

/** Containment: a skill seeding cannot read is one it cannot judge, so it is
 *  neither refreshed nor archived — and the rest are still reconciled. One
 *  unreadable skill used to abort the whole pass, failing the lookup of an
 *  unrelated skill with ITS error, and the pass never ran again. */
function leftAloneBySeeding(id: string, err: unknown): void {
  logger().warn("skills", `skill "${id}" could not be read; seeding leaves it alone`, {
    error: (err as Error).message,
  });
}

/** The ids `seed/skills/` currently ships, resolved the same way seeding does. */
async function listSeedSkillIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  const entries = await fs.readdir(SEED_DIR, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const raw = await fs.readFile(path.join(SEED_DIR, entry.name, SKILL_FILE), "utf8").catch(() => null);
    if (raw === null) continue;
    ids.add(slugify(asString(parseFrontmatter(raw).meta.name) || entry.name));
  }
  return ids;
}

// Tracked PER DATA ROOT, not per process. `dataDir()` is env-driven and BOS
// changes it at runtime (a feature-branch data clone, a per-user container), so
// a single boolean meant only the FIRST root ever got seeded — after switching
// roots, the seeded agents/skills would silently never appear there.
const seededRoots = new Set<string>();
async function ensureSeed(): Promise<void> {
  const root = skillsDir();
  if (seededRoots.has(root)) return;
  seededRoots.add(root);
  await fs.mkdir(root, { recursive: true });
  // Every subfolder of seed/skills/ is reconciled into data/skills/: seeded when
  // absent, refreshed when BOS's own copy is untouched and the shipped version
  // has changed, archived when the seed drops it, and left strictly alone once
  // anything local has edited it. Mirrors subagents/store.ts's agent seeding
  // exactly — see seed-sync.ts for why a stamp is needed to tell those apart.
  const entries = await fs.readdir(SEED_DIR, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await seedFromDiskPath(path.join(SEED_DIR, entry.name));
    } catch (err) {
      leftAloneBySeeding(entry.name, err);
    }
  }
  await archiveDroppedSeedSkills(await listSeedSkillIds());

  // 073 — a method pack's skills are read in place from the pack
  // (`skills/method-skills.ts`), never linked or copied here. What earlier BOS
  // put here is removed — BOS's own links and untouched copies; a copy the
  // user edited stays, as their library skill.
  await removeMethodSkillsFromTheLibrary();

  // Marketplace items may bundle their own skills (040-okf-knowledge-base) —
  // reconciled here for the same reason the agent store does it: an
  // already-installed item that gains a skill would otherwise never surface it.
  // Memoized across both stores, so this scan runs once per process.
  await reconcileInstalledItemAssets();
}

/** Reconcile `data/skills/` against every registered method (073 FR-003). */
async function removeMethodSkillsFromTheLibrary(): Promise<void> {
  const { listMethods } = await import("@/lib/specs/method/registry");
  const { ensureBuiltinMethod } = await import("@/lib/specs/method/resolve");
  const { removeMethodSkillsFromLibrary } = await import("@/system/marketplace/install/bundledAssets");
  ensureBuiltinMethod();
  const kept = await removeMethodSkillsFromLibrary(listMethods().map((m) => m.id));
  for (const id of kept) {
    logger().warn("skills", `kept "${id}" as a library skill: it is a method pack's skill the user edited`, { id });
  }
}

function toMarkdown(s: Skill): string {
  return buildFrontmatter(
    {
      name: s.name,
      description: s.description,
      when_to_use: s.whenToUse,
      score: s.score?.toString(),
      created_by: s.createdBy,
      pinned: s.pinned ? "true" : undefined,
    },
    s.content,
  );
}

function fromMarkdown(id: string, src: string, extras: Partial<Pick<Skill, "scripts" | "references">> = {}): Skill {
  const { meta, body } = parseFrontmatter(src);
  return {
    id,
    name: asString(meta.name) || id,
    description: asString(meta.description) || "",
    whenToUse: asString(meta.when_to_use),
    content: body,
    score: meta.score ? Number(asString(meta.score)) : undefined,
    createdBy: (asString(meta.created_by) as Skill["createdBy"]) || undefined,
    pinned: asString(meta.pinned) === "true",
    ...extras,
  };
}

/** A filesystem error from inside skill `id`'s directory, naming the path
 *  within the skill instead of the host path — an agent handed the host path
 *  takes it to file_read, which only sees the VFS (fs-error.ts). */
function skillFsError(err: unknown, id: string, dirPath: string, relPath = ""): unknown {
  const host = (err as NodeJS.ErrnoException).path;
  const rel = host ? path.relative(dirPath, host) : relPath;
  return fsErrorAt(err, rel && !rel.startsWith("..") ? `'${rel}' in skill "${id}"` : `in skill "${id}"`);
}

/** NOT a skip on failure: the writer removes every asset missing from what was
 *  read, so a file left out here because it could not be read was deleted by
 *  the next edit to any other part of the skill. Only one that is gone is. */
async function readAssetsDir(dir: string): Promise<SkillAsset[]> {
  if (!(await pathExists(dir))) return [];
  const files = (await fs.readdir(dir)).filter((f) => !f.startsWith("."));
  const out: SkillAsset[] = [];
  for (const name of files.sort()) {
    const full = path.join(dir, name);
    const stat = await orAbsent(fs.stat(full));
    if (!stat?.isFile()) continue;
    out.push({ name, content: await fs.readFile(full, "utf8") });
  }
  return out;
}

/** A relative path that stays inside the skill directory. Rejects absolute
 *  paths, `..` and backslashes — the same jail `safeAssetName` gives a flat
 *  name, extended to the nested ones a pack's own layout needs. */
function safeRelPath(rel: string): string {
  const normalised = path.normalize(rel).replace(/\\/g, "/");
  if (!normalised || path.isAbsolute(normalised) || normalised.split("/").some((p) => p === "..")) {
    throw new Error(`Invalid asset path: ${rel}`);
  }
  return normalised;
}

/**
 * Every file under the skill directory that is not `SKILL.md` and not already
 * carried by `scripts`/`references`, keyed by relative path.
 *
 * Recursive, and deliberately without a list of expected directory names — see
 * CARRIED_SUBDIRS' note. `__pycache__` is skipped because BMAD's scripts are
 * Python and a byte-cache is build output, not content; a dotfile is skipped for
 * the same reason it is everywhere else here.
 */
async function readSkillFiles(dir: string, rel = ""): Promise<SkillAsset[]> {
  const full = rel ? path.join(dir, rel) : dir;
  // NOT `.catch(() => [])`: a skill directory that cannot be READ is not one
  // with no extra files, and treating it as empty would drop a pack's templates
  // and report success.
  let entries;
  try {
    entries = await fs.readdir(full, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const out: SkillAsset[] = [];
  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith(".")) continue;
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      // Only at the TOP level: a nested `scripts/` inside `steps/` is ordinary
      // content and must be carried.
      if (!rel && CARRIED_SUBDIRS.has(e.name)) continue;
      out.push(...(await readSkillFiles(dir, childRel)));
      continue;
    }
    if (!e.isFile()) continue;
    if (!rel && e.name === SKILL_FILE) continue;
    out.push({ name: childRel, content: await fs.readFile(path.join(dir, childRel), "utf8") });
  }
  return out;
}

/** Write `files` under the skill directory, removing tracked files that are no
 *  longer present. Scoped to what `readSkillFiles` would return, so it can never
 *  delete SKILL.md, `scripts/` or `references/`. */
async function writeSkillFiles(dir: string, files: SkillAsset[] | undefined): Promise<void> {
  if (files === undefined) return;
  const keep = new Set(files.map((f) => safeRelPath(f.name)));
  for (const existing of await readSkillFiles(dir)) {
    if (!keep.has(existing.name)) await fs.rm(path.join(dir, existing.name), { force: true });
  }
  for (const f of files) {
    const rel = safeRelPath(f.name);
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await writeFileAtomic(abs, f.content ?? "");
  }
}

async function writeAssetsDir(dir: string, assets: SkillAsset[] | undefined): Promise<void> {
  if (assets === undefined) return;
  await fs.mkdir(dir, { recursive: true });
  const existing = (await fs.readdir(dir)).filter((f) => !f.startsWith("."));
  const keep = new Set(assets.map((a) => safeAssetName(a.name)));
  for (const name of existing) {
    if (!keep.has(name)) await fs.rm(path.join(dir, name), { force: true, recursive: true });
  }
  for (const asset of assets) {
    const name = safeAssetName(asset.name);
    await writeFileAtomic(path.join(dir, name), asset.content ?? "");
  }
}

async function listSkillIds(): Promise<string[]> {
  const names = (await orAbsent(fs.readdir(skillsDir()))) ?? [];
  const ids = new Set<string>();
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const full = path.join(skillsDir(), name);
    try {
      // Absent: a link to an uninstalled item's skill.
      const stat = await orAbsent(fs.stat(full));
      if (stat?.isDirectory()) {
        if (await pathExists(path.join(full, SKILL_FILE))) ids.add(name);
      } else if (stat?.isFile() && name.endsWith(".md")) {
        ids.add(name.replace(/\.md$/, ""));
      }
    } catch (err) {
      leftOutOfLibrary(name, err);
    }
  }
  return [...ids];
}

/** Containment, not absence: one skill that cannot be read must not take the
 *  library — and with it every agent's prompt — down with it. It is left out,
 *  and the log says which and why. */
function leftOutOfLibrary(id: string, err: unknown): void {
  logger().warn("skills", `skill "${id}" could not be read; it is left out of the library`, {
    error: (err as Error).message,
  });
}

/**
 * Read-only detection for one skill directory. Keyed on the SYMLINK ITSELF —
 * not on where it resolves — because the guard must hold even for a link whose
 * text this code did not write (an absolute target, a hand-made link): any
 * write through a symlink lands outside data/skills/, typically inside a
 * marketplace clone that `git pull` owns.
 */
async function skillLinkInfo(id: string): Promise<{ readOnly: boolean; sourceItemId?: string }> {
  const p = path.join(skillsDir(), id);
  const st = await fs.lstat(p).catch(() => null);
  if (!st?.isSymbolicLink()) return { readOnly: false };
  const link = await fs.readlink(p).catch(() => null);
  const parts = link ? path.normalize(link).split(path.sep) : [];
  const sourceItemId = parts[0] === ".." && parts[1] === "system" && parts[2] ? parts[2] : undefined;
  return { readOnly: true, sourceItemId };
}

function readOnlySkillError(id: string, sourceItemId?: string): Error {
  const from = sourceItemId ? ` — it is installed from item "${sourceItemId}"` : "";
  return new Error(
    `Skill "${id}" is read-only${from}: its content lives in the installed item's source. ` +
      `Update or uninstall the item instead, or duplicate the skill under a new name to edit it.`,
  );
}

async function readSkillById(id: string, withAssets: boolean): Promise<Skill | undefined> {
  try {
    return await readSkillFrom(id, withAssets);
  } catch (err) {
    throw skillFsError(err, id, path.join(skillsDir(), id));
  }
}

/** Read the skill in directory `dir` (`<dir>/SKILL.md`), or undefined when it
 *  has none. THE skill reader: the library (`data/skills/<id>`) and a method's
 *  own root (`<pack>/skills/<id>`, 073) both read through it. */
export async function readSkillAt(dir: string, id: string, withAssets: boolean): Promise<Skill | undefined> {
  const dirFile = path.join(dir, SKILL_FILE);
  if (!(await pathExists(dirFile))) return undefined;
  const extras: Partial<Pick<Skill, "scripts" | "references" | "files">> = {};
  if (withAssets) {
    extras.scripts = await readAssetsDir(path.join(dir, SCRIPTS_DIR));
    extras.references = await readAssetsDir(path.join(dir, REFERENCES_DIR));
    extras.files = await readSkillFiles(dir);
  }
  try {
    return fromMarkdown(id, await fs.readFile(dirFile, "utf8"), extras);
  } catch (err) {
    throw skillFsError(err, id, dir);
  }
}

async function readSkillFrom(id: string, withAssets: boolean): Promise<Skill | undefined> {
  const dirPath = path.join(skillsDir(), id);
  const skill = await readSkillAt(dirPath, id, withAssets);
  if (skill) {
    const { readOnly, sourceItemId } = await skillLinkInfo(id);
    if (readOnly) {
      skill.readOnly = true;
      skill.sourceItemId = sourceItemId;
    }
    return skill;
  }
  const flatFile = path.join(skillsDir(), `${id}.md`);
  if (await pathExists(flatFile)) {
    const extras = withAssets ? { scripts: [] as SkillAsset[], references: [] as SkillAsset[], files: [] as SkillAsset[] } : {};
    return fromMarkdown(id, await fs.readFile(flatFile, "utf8"), extras);
  }
  return undefined;
}

async function writeSkill(s: Skill): Promise<void> {
  // The LAST line of defence, so every caller is covered: a write through a
  // symlinked skill dir would land inside the installed item's source.
  const info = await skillLinkInfo(s.id);
  if (info.readOnly) throw readOnlySkillError(s.id, info.sourceItemId);
  const dirPath = path.join(skillsDir(), s.id);
  await fs.mkdir(dirPath, { recursive: true });
  await writeFileAtomic(path.join(dirPath, SKILL_FILE), toMarkdown(s));
  await writeAssetsDir(path.join(dirPath, SCRIPTS_DIR), s.scripts);
  await writeAssetsDir(path.join(dirPath, REFERENCES_DIR), s.references);
  await writeSkillFiles(dirPath, s.files);
  // Remove any legacy flat-file copy.
  const flatFile = path.join(skillsDir(), `${s.id}.md`);
  if (await pathExists(flatFile)) await fs.rm(flatFile, { force: true });
}

export async function listSkills(): Promise<Skill[]> {
  await ensureSeed();
  const ids = await listSkillIds();
  const skills: Skill[] = [];
  for (const id of ids) {
    try {
      const s = await readSkillById(id, false);
      if (s) skills.push(s);
    } catch (err) {
      leftOutOfLibrary(id, err);
    }
  }
  return skills;
}

// LLM tool callers occasionally invent a namespace prefix (e.g. "skill:foo")
// even when told to copy the id verbatim — strip it defensively so lookups
// don't fail on an otherwise-correct id.
function normalizeSkillRef(idOrName: string): string {
  return idOrName.trim().replace(/^skills?:\s*/i, "");
}

export async function getSkill(idOrName: string): Promise<Skill | undefined> {
  await ensureSeed();
  const key = normalizeSkillRef(idOrName).toLowerCase();
  const direct = await readSkillById(key, true);
  if (direct) return direct;
  const ids = await listSkillIds();
  for (const id of ids) {
    const s = await readSkillById(id, true);
    if (s && (s.id.toLowerCase() === key || s.name.toLowerCase() === key)) return s;
  }
  return undefined;
}

/** Resolve a skill's on-disk directory by id or name (undefined if not found or
 *  the skill is a legacy flat-file with no bundled resources). */
async function skillDir(idOrName: string): Promise<string | undefined> {
  const skill = await getSkill(idOrName);
  if (!skill) return undefined;
  const dir = path.join(skillsDir(), skill.id);
  return (await pathExists(path.join(dir, SKILL_FILE))) ? dir : undefined;
}

/** Progressive disclosure: read a bundled file from a skill's directory by
 *  relative path — a reference doc, a script, or any sibling of SKILL.md (e.g.
 *  pptx keeps `editing.md` / `scripts/thumbnail.py`). Path-guarded to the skill
 *  directory so the model can't traverse out of it. */
export async function readSkillFile(idOrName: string, relPath: string): Promise<string> {
  const dir = await skillDir(idOrName);
  if (!dir) throw new Error(`No skill "${idOrName}" (or it has no bundled files).`);
  return readSkillFileIn(dir, relPath, idOrName);
}

/** `readSkillFile` for a skill already resolved to its directory (a method's
 *  own root, 073). Same path guard. */
export async function readSkillFileIn(dir: string, relPath: string, idOrName: string): Promise<string> {
  const abs = path.resolve(dir, relPath);
  const rel = path.relative(dir, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes skill directory: ${relPath}`);
  }
  return fs.readFile(abs, "utf8").catch((err: unknown) => {
    throw skillFsError(err, idOrName, dir, relPath);
  });
}

/** List a skill's bundled files (relative paths, excluding SKILL.md itself) so
 *  the agent can discover references/scripts to read with readSkillFile. */
export async function listSkillFiles(idOrName: string): Promise<string[]> {
  const base = await skillDir(idOrName);
  if (!base) return [];
  return listSkillFilesIn(base, idOrName);
}

/** `listSkillFiles` for a skill already resolved to its directory (073). */
export async function listSkillFilesIn(base: string, idOrName: string): Promise<string[]> {
  const root: string = base;
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    const entries = await fs.readdir(d, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (!(d === root && e.name === SKILL_FILE)) out.push(path.relative(root, full));
    }
  }
  try {
    await walk(root);
  } catch (err) {
    throw skillFsError(err, idOrName, root);
  }
  return out.sort();
}

/** Copy a skill's bundled files (SKILL.md, scripts/, references, siblings) INTO
 *  destDir so a sandbox can run the skill's scripts with the relative paths its
 *  SKILL.md uses (e.g. `python scripts/office/unpack.py`). Returns false if the
 *  skill has no bundled directory. */
export async function stageSkillFiles(idOrName: string, destDir: string): Promise<boolean> {
  const dir = await skillDir(idOrName);
  if (!dir) return false;
  await stageSkillDir(dir, destDir);
  return true;
}

/** `stageSkillFiles` for a skill already resolved to its directory (073). */
export async function stageSkillDir(dir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  // dereference: a symlinked (item-installed) skill must be staged as REAL
  // files — reproducing the link in a sandbox leaves `../system/<id>/…`
  // resolving to nothing, and every script path in the skill breaks.
  await fs.cp(dir, destDir, { recursive: true, dereference: true });
}

/**
 * Why `name` cannot become a NEW skill, or undefined when it can. `saveSkill`
 * is create-or-replace by the id it slugs from the name, so a caller that means
 * "create" — the slow loop's `skill_create`, whose name comes from a model
 * reading transcript text — must ask first:
 *   - the id (or name) is a library skill's already — seeded, the user's, an
 *     agent's or an installed item's: saving would replace it;
 *   - the id is a method pack's skill's: a library skill of that id is served
 *     instead of it to every run not working in that method (resolveRunSkill).
 */
export async function newSkillConflict(name: string): Promise<string | undefined> {
  const id = slugify(name);
  const existing = (await getSkill(id)) ?? (await getSkill(name));
  if (existing) return `a skill "${existing.id}" already exists — it would be replaced`;
  const { listMethods } = await import("@/lib/specs/method/registry");
  const { ensureBuiltinMethod } = await import("@/lib/specs/method/resolve");
  const { methodSkill } = await import("./method-skills");
  ensureBuiltinMethod();
  for (const m of listMethods()) {
    const hit = await methodSkill(m.id, id, false);
    if (hit) return `"${hit.skill.id}" is a skill of the method ${m.label} ("${m.id}") — a library skill of that id would shadow it`;
  }
  return undefined;
}

export async function saveSkill(input: {
  name: string;
  description: string;
  content: string;
  whenToUse?: string;
  score?: number;
  scripts?: SkillAsset[];
  references?: SkillAsset[];
  /** Everything outside `scripts/`/`references/`, keyed by relative path. Pass
   *  it only when you mean to rewrite those files — `undefined` leaves whatever
   *  is on disk alone (see `writeSkillFiles`), which is what every caller that
   *  only touches the body relies on. */
  files?: SkillAsset[];
  createdBy?: Skill["createdBy"];
  pinned?: boolean;
  /** When renaming an existing skill, pass its current id so the old directory is removed. */
  previousId?: string;
}): Promise<Skill> {
  await ensureSeed();
  const id = slugify(input.name);
  // Preserve provenance/pin across edits unless explicitly overridden.
  const prior = await readSkillById(input.previousId ?? id, false).catch(() => undefined);
  const skill: Skill = {
    id,
    name: input.name,
    description: input.description,
    whenToUse: input.whenToUse,
    content: input.content,
    score: input.score,
    scripts: input.scripts,
    references: input.references,
    files: input.files,
    createdBy: input.createdBy ?? prior?.createdBy ?? "agent",
    pinned: input.pinned ?? prior?.pinned ?? false,
  };
  await writeSkill(skill);
  if (input.previousId && input.previousId !== id) {
    await removeSkill(input.previousId);
  }
  return skill;
}

const ARCHIVE_DIR = path.join(skillsDir(), ".archive");

/** Which asset array a bundled file lives in, and where inside it. A skill's
 *  sub-files are split across three arrays with two different naming schemes —
 *  `scripts`/`references` hold BARE names under their directory, `files` holds
 *  relative paths — so every lookup here goes through one flattening. */
interface SubFile {
  /** The path as the skill itself writes it: `references/design.md`. */
  rel: string;
  kind: "scripts" | "references" | "files";
  index: number;
  content: string;
}

/** Every bundled file of a skill, addressed by its relative path. Mirrors
 *  `listSkillFiles` — the same set, read off the already-loaded Skill rather
 *  than off the disk a second time. */
function subFilesOf(skill: Skill): SubFile[] {
  const out: SubFile[] = [];
  for (const [kind, prefix, assets] of [
    ["scripts", `${SCRIPTS_DIR}/`, skill.scripts],
    ["references", `${REFERENCES_DIR}/`, skill.references],
    ["files", "", skill.files],
  ] as const) {
    (assets ?? []).forEach((a, index) => out.push({ rel: `${prefix}${a.name}`, kind, index, content: a.content }));
  }
  return out;
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The asset arrays to hand `saveSkill` so that ONE sub-file's edit persists.
 *  Only the edited array is passed through for `files`: left `undefined`,
 *  `writeSkillFiles` is a no-op, which is exactly what a body-only patch wants. */
function withEditedSubFile(skill: Skill, hit: SubFile, content: string): Pick<Skill, "scripts" | "references" | "files"> {
  const replaceAt = (assets: SkillAsset[] | undefined) =>
    (assets ?? []).map((a, i) => (i === hit.index ? { ...a, content } : a));
  return {
    scripts: hit.kind === "scripts" ? replaceAt(skill.scripts) : skill.scripts,
    references: hit.kind === "references" ? replaceAt(skill.references) : skill.references,
    // Untouched unless the edit landed there — see the `files` note on saveSkill.
    ...(hit.kind === "files" ? { files: replaceAt(skill.files) } : {}),
  };
}

/** The asset arrays for a CREATE-or-replace of one bundled file.
 *
 *  An existing file goes through `withEditedSubFile` unchanged; a NEW one is
 *  routed to the array its path belongs to by the same rule `subFilesOf`
 *  flattens — `scripts/<name>` and `references/<name>` to their arrays as BARE
 *  names, everything else to `files` as the relative path it was given. */
function withUpsertedSubFile(
  skill: Skill,
  rel: string,
  content: string,
): Pick<Skill, "scripts" | "references" | "files"> | { error: string } {
  const hit = subFilesOf(skill).find((f) => f.rel === rel);
  if (hit) return withEditedSubFile(skill, hit, content);

  const segments = rel.split("/");
  for (const [kind, dir] of [
    ["scripts", SCRIPTS_DIR],
    ["references", REFERENCES_DIR],
  ] as const) {
    if (segments[0] !== dir) continue;
    // `scripts/` and `references/` are FLAT: `writeAssetsDir` writes bare names
    // and `readSkillFiles` skips both directories entirely, so a nested path
    // under one has nowhere to live. Refused by name rather than silently
    // flattened into `<dir>/<basename>`, which is a file the caller did not ask
    // for and would overwrite.
    if (segments.length !== 2 || !segments[1]) {
      return {
        error: `"${rel}" is nested under ${dir}/, which holds flat file names only — use ${dir}/<name>, or put it under another directory.`,
      };
    }
    const added = [...(skill[kind] ?? []), { name: segments[1], content }];
    return {
      scripts: kind === "scripts" ? added : skill.scripts,
      references: kind === "references" ? added : skill.references,
      // Left out, so `writeSkillFiles` leaves the rest of the directory alone —
      // see the `files` note on saveSkill.
    };
  }
  // The whole array, not just the addition: `writeSkillFiles` removes every
  // tracked file the array no longer carries.
  return { scripts: skill.scripts, references: skill.references, files: [...(skill.files ?? []), { name: rel, content }] };
}

/**
 * Write ONE bundled file of a skill by relative path: created when absent,
 * fully replaced when present.
 *
 * The create-or-replace primitive `patchSkill` structurally cannot be — it
 * replaces found text, so a reference document that does not exist yet has no
 * anchor to aim at. Together they are the write half of the read surface
 * (`readSkillFile`/`listSkillFiles`), which could always reach every bundled
 * file while the write path stopped at the SKILL.md body.
 *
 * Errors come back through the return value, like `patchSkill`'s: this is the
 * LLM tool surface and the model needs the reason — above all the read-only
 * skill's "duplicate it to edit it" — in-band.
 */
export async function upsertSkillFile(
  idOrName: string,
  relPath: string,
  content: string,
): Promise<Skill | { error: string }> {
  const skill = await getSkill(idOrName);
  if (!skill) return { error: `No skill "${idOrName}".` };
  if (skill.readOnly) return { error: readOnlySkillError(skill.id, skill.sourceItemId).message };

  let rel: string;
  try {
    rel = safeRelPath(relPath);
  } catch (err) {
    // Bound, not discarded (this file is in eslint's BASELINE, so the rule will
    // not catch a swallow here): safeRelPath's message already names the
    // offending path, and the model is the one that has to correct it.
    return { error: (err as Error).message };
  }
  if (rel === SKILL_FILE) {
    return {
      error: `${SKILL_FILE} is the skill's own instructions, not a bundled file — edit it with skill_patch, or rewrite the skill with skill_save.`,
    };
  }

  const assets = withUpsertedSubFile(skill, rel, content);
  if ("error" in assets) return assets;
  return saveSkill({
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    score: skill.score,
    content: skill.content,
    ...assets,
  });
}

/**
 * Targeted edit: replace the first occurrence of `find` ANYWHERE in the skill.
 *
 * A skill is not one file (048 FR-024), and self-heal case 0062 proved the cost
 * of pretending otherwise: the Diagnostician correctly anchored a class-b edit
 * in `bos-domain/references/design.md`, and Approve answered `Search text not
 * found in "bos-domain"` because this function only ever searched
 * `skill.content` — the SKILL.md body. The reference files were loaded on the
 * Skill object the whole time and never looked at.
 *
 * Resolution order, deliberately:
 *   1. the SKILL.md body (unchanged behaviour, so every existing caller is
 *      byte-for-byte unaffected);
 *   2. `file`, when the caller named one — path-guarded to the skill directory;
 *   3. the whole skill, and only if EXACTLY ONE bundled file contains the
 *      anchor. Two candidates is an ambiguity error naming both, never a guess:
 *      picking the wrong file here silently edits a document nobody reviewed.
 *
 * Errors go through the return value rather than a throw: this is the LLM tool
 * surface and the consent gate, and both need the reason in-band.
 */
export async function patchSkill(
  idOrName: string,
  find: string,
  replace: string,
  file?: string,
): Promise<Skill | { error: string }> {
  const skill = await getSkill(idOrName);
  if (!skill) return { error: `No skill "${idOrName}".` };
  // Through the error channel, not a throw — this is the LLM tool surface, and
  // the model needs the "duplicate it to edit it" recovery path in-band.
  if (skill.readOnly) return { error: readOnlySkillError(skill.id, skill.sourceItemId).message };

  const base = {
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    score: skill.score,
  };

  // (a) The SKILL.md body wins when the caller did not name a file.
  if (!file && skill.content.includes(find)) {
    return saveSkill({
      ...base,
      content: skill.content.replace(find, replace),
      scripts: skill.scripts,
      references: skill.references,
    });
  }

  const subFiles = subFilesOf(skill);

  // (b) An explicitly named bundled file.
  if (file) {
    let rel: string;
    try {
      rel = safeRelPath(file);
    } catch {
      return { error: `Path escapes skill directory: ${file}` };
    }
    if (rel === SKILL_FILE) {
      if (!skill.content.includes(find)) return { error: `Search text not found in ${SKILL_FILE} of "${skill.name}".` };
      return saveSkill({
        ...base,
        content: skill.content.replace(find, replace),
        scripts: skill.scripts,
        references: skill.references,
      });
    }
    const hit = subFiles.find((f) => f.rel === rel);
    if (!hit) return { error: `No file "${rel}" in skill "${skill.name}".` };
    const count = occurrences(hit.content, find);
    if (count === 0) return { error: `Search text not found in ${rel} of "${skill.name}".` };
    if (count > 1) {
      return { error: `Search text occurs ${count} times in ${rel} of "${skill.name}" — extend it until it is unique.` };
    }
    return saveSkill({ ...base, content: skill.content, ...withEditedSubFile(skill, hit, hit.content.replace(find, replace)) });
  }

  // (c) Whole-skill fallback — unique match or nothing.
  const matches = subFiles.filter((f) => f.content.includes(find));
  if (matches.length === 0) return { error: `Search text not found in "${skill.name}".` };
  if (matches.length > 1) {
    return {
      error:
        `Search text appears in ${matches.length} files of "${skill.name}" (${matches.map((m) => m.rel).join(", ")}) — ` +
        "name the one to edit with `file`.",
    };
  }
  const hit = matches[0];
  const count = occurrences(hit.content, find);
  if (count > 1) {
    return { error: `Search text occurs ${count} times in ${hit.rel} of "${skill.name}" — extend it until it is unique.` };
  }
  return saveSkill({ ...base, content: skill.content, ...withEditedSubFile(skill, hit, hit.content.replace(find, replace)) });
}

export async function setSkillPinned(idOrName: string, pinned: boolean): Promise<Skill | undefined> {
  const skill = await getSkill(idOrName);
  if (!skill) return undefined;
  return saveSkill({
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    content: skill.content,
    score: skill.score,
    scripts: skill.scripts,
    references: skill.references,
    pinned,
  });
}

/** Archive (never delete) — moves the skill under data/skills/.archive/<id>. Restorable. */
export async function archiveSkill(idOrName: string): Promise<boolean> {
  const skill = await getSkill(idOrName);
  if (!skill) return false;
  // An installed item's skill is not the Curator's to archive — renaming the
  // symlink into .archive/ would just dangle there while the next reconcile
  // pass re-links the skill anyway. Uninstalling the item is the removal path.
  if (skill.readOnly) return false;
  await fs.mkdir(ARCHIVE_DIR, { recursive: true });
  const to = path.join(ARCHIVE_DIR, skill.id);
  await fs.rm(to, { recursive: true, force: true }).catch(() => {});
  const dir = path.join(skillsDir(), skill.id);
  if (await pathExists(dir)) {
    await fs.rename(dir, to);
    return true;
  }
  const flat = path.join(skillsDir(), `${skill.id}.md`);
  if (await pathExists(flat)) {
    await fs.mkdir(to, { recursive: true });
    await fs.rename(flat, path.join(to, SKILL_FILE));
    return true;
  }
  return false;
}

export async function restoreSkill(id: string): Promise<boolean> {
  const from = path.join(ARCHIVE_DIR, id);
  if (!(await pathExists(from))) return false;
  await fs.rename(from, path.join(skillsDir(), id));
  return true;
}

export async function listArchivedIds(): Promise<string[]> {
  return (await fs.readdir(ARCHIVE_DIR).catch(() => [])).filter((n) => !n.startsWith("."));
}

export async function removeSkill(idOrName: string): Promise<void> {
  const s = await getSkill(idOrName);
  if (!s) return;
  if (s.readOnly) throw readOnlySkillError(s.id, s.sourceItemId);
  const dirPath = path.join(skillsDir(), s.id);
  if (await pathExists(dirPath)) await fs.rm(dirPath, { recursive: true, force: true });
  const flatFile = path.join(skillsDir(), `${s.id}.md`);
  if (await pathExists(flatFile)) await fs.rm(flatFile, { force: true });
}
