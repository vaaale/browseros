import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "@/os/path-exists";

// A repository's branches and its current branch, read from git's ref files —
// no git process (057 T059). Inside BOS's server, a Next dev server of ~6 GB
// that the Supervisor runs in production too, spawning git costs ~500 ms a
// time, and Build Studio's tree asked two questions of every store on every
// load: 2 s for two stores with no draft branch at all. Both answers are plain
// files in the default ("files") ref format: `HEAD`, loose refs under
// `refs/heads/`, and `packed-refs`.
//
// The contract is git's own answer (tests/specs/git-refs-on-disk.test.ts). A
// repository that keeps its refs some other way (reftable) answers
// `undefined`: the caller asks git, rather than this guessing.

interface GitDirs {
  /** This checkout's git directory: its own HEAD. */
  gitDir: string;
  /** The repository's: its refs, shared by every worktree. */
  commonDir: string;
}

/** Find the git directory the way git does: `.git` in (the real path of) `start` or an ancestor,
 *  never climbing into a GIT_CEILING_DIRECTORIES entry; a `.git` FILE (a linked
 *  worktree) points at its git directory, whose `commondir` names the
 *  repository's. */
async function gitDirsOf(start: string): Promise<GitDirs> {
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? "").split(":").filter(Boolean).map((d) => path.resolve(d));
  // From where `start` really is: git runs in a chdir()-ed process, whose cwd
  // the kernel has already resolved through any symlink (a registered
  // repository's store is a link to a subdirectory of it).
  let dir = await fs.realpath(start);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    const stat = await orAbsent(fs.stat(dotGit));
    if (stat?.isDirectory()) return withCommonDir(dotGit);
    if (stat?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, "utf8"));
      if (!pointer) throw new Error(`${dotGit} is not a gitdir pointer`);
      return withCommonDir(path.resolve(dir, pointer[1].trim()));
    }
    const parent = path.dirname(dir);
    if (parent === dir || ceilings.includes(parent)) throw new Error(`${start} is not a git repository (or any parent up to a ceiling)`);
    dir = parent;
  }
}

async function withCommonDir(gitDir: string): Promise<GitDirs> {
  const common = await orAbsent(fs.readFile(path.join(gitDir, "commondir"), "utf8"));
  return { gitDir, commonDir: common ? path.resolve(gitDir, common.trim()) : gitDir };
}

/** Refs kept as files? A reftable repository says so in its config. */
async function refsAreFiles(commonDir: string): Promise<boolean> {
  const config = (await orAbsent(fs.readFile(path.join(commonDir, "config"), "utf8"))) ?? "";
  return !/^\s*refstorage\s*=\s*reftable\s*$/im.test(config);
}

/** The branch checked out at `start`: its name, `null` when HEAD is detached,
 *  `undefined` when git must be asked. Throws when `start` is in no repository. */
export async function currentBranchOnDisk(start: string): Promise<string | null | undefined> {
  const { gitDir, commonDir } = await gitDirsOf(start);
  if (!(await refsAreFiles(commonDir))) return undefined;
  const head = (await fs.readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  return ref ? ref[1] : null;
}

/** Local branches whose name starts with `prefix` (e.g. "bos/"), sorted —
 *  `undefined` when git must be asked. Throws when `start` is in no repository. */
export async function branchesOnDisk(start: string, prefix: string): Promise<string[] | undefined> {
  const { commonDir } = await gitDirsOf(start);
  if (!(await refsAreFiles(commonDir))) return undefined;
  const names = new Set<string>();

  const heads = path.join(commonDir, "refs", "heads");
  const walk = async (dir: string): Promise<void> => {
    const entries = await orAbsent(fs.readdir(dir, { withFileTypes: true }));
    for (const e of entries ?? []) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && !e.name.endsWith(".lock")) names.add(path.relative(heads, p).split(path.sep).join("/"));
    }
  };
  await walk(heads);

  // packed-refs: "<sha> refs/heads/<name>" lines, plus "#" header and "^"
  // peeled-tag lines. A deleted branch is removed from it by git itself.
  const packed = (await orAbsent(fs.readFile(path.join(commonDir, "packed-refs"), "utf8"))) ?? "";
  for (const line of packed.split("\n")) {
    const m = /^[0-9a-f]{40,64} refs\/heads\/(.+)$/.exec(line.trim());
    if (m) names.add(m[1]);
  }
  return [...names].filter((n) => n.startsWith(prefix)).sort();
}
