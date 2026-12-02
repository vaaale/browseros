import "server-only";
import path from "node:path";
import { execFile } from "@/lib/process";

// Symbolic links in a registered marketplace's repository (someone else's).
//
// `relPathOk` checks a catalog path's TEXT; git checks a symlink out as a
// symlink. So a repository that commits `items/x/app/leak -> /home/…/data/…`
// passes every textual check, and whatever reads the item — the app route, an
// adopted spec, a skill, an item's docs — follows the link onto the host. A
// registered repository whose links lead outside it is refused at the add and
// at every sync, before it is registered or moved.
//
// Judged from git's own tree, not the work tree: a sync must decide BEFORE it
// fast-forwards, and the tree it would move to exists only as objects. And
// judged where each link really leads — through the other links in the tree —
// not by its text: `escape -> up/..` reads as inside, but with `up -> ../..`
// it is the repository's parent.

/** A git tree path (`/`-separated, relative to the repository root) → the
 *  link's target, as committed. */
export type TreeLinks = ReadonlyMap<string, string>;

const MAX_HOPS = 40; // as the kernel's own limit on following links

/**
 * The links in `links` that lead outside the repository, as `<path> → <target>`.
 * An absolute target is outside; so is a cycle (it leads nowhere a reader could
 * use, and is refused rather than resolved). Pure — the tree is the whole
 * input, since git stores nothing beneath a symlink.
 */
export function linksLeavingTree(links: TreeLinks): string[] {
  // The real location of `linkPath`'s target as path segments under the root,
  // or null when it leaves the root.
  const resolveLink = (linkPath: string, hops: number): string[] | null => {
    const target = links.get(linkPath)!;
    if (hops > MAX_HOPS || path.posix.isAbsolute(target)) return null;
    const at = linkPath.split("/").slice(0, -1);
    for (const seg of target.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (at.length === 0) return null;
        at.pop();
        continue;
      }
      at.push(seg);
      const here = at.join("/");
      if (links.has(here)) {
        const real = resolveLink(here, hops + 1);
        if (real === null) return null;
        at.splice(0, at.length, ...real);
      }
    }
    return at;
  };
  return [...links.keys()].filter((p) => resolveLink(p, 0) === null).map((p) => `${p} → ${links.get(p)}`);
}

async function git(args: string[], cwd: string): Promise<Buffer> {
  const { stdout } = await execFile("git", args, { cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" });
  return stdout;
}

/** Every symbolic link in the tree of `rev` in the repository at `repoDir`. */
export async function treeLinks(repoDir: string, rev: string): Promise<TreeLinks> {
  // `-l` gives each blob's size, which is what splits the one `git show` of
  // every link's blob below (it prints them back to back, unseparated).
  const listing = (await git(["ls-tree", "-r", "-z", "-l", "--full-tree", rev], repoDir)).toString("utf8");
  const entries = listing
    .split("\u0000")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, , object, size] = line.slice(0, tab).split(/\s+/);
      return { mode, object, size: Number(size), path: line.slice(tab + 1) };
    })
    .filter((e) => e.mode === "120000");
  const links = new Map<string, string>();
  for (let i = 0; i < entries.length; i += 500) {
    const batch = entries.slice(i, i + 500);
    const blobs = await git(["show", ...batch.map((e) => e.object)], repoDir);
    let at = 0;
    for (const e of batch) {
      links.set(e.path, blobs.subarray(at, at + e.size).toString("utf8"));
      at += e.size;
    }
    if (at !== blobs.length) {
      throw new Error(`Could not read the symbolic links of ${rev} in ${repoDir}: git printed ${blobs.length} bytes for ${at}`);
    }
  }
  return links;
}

/** The links in the tree of `rev` that lead outside the repository at `repoDir`. */
export async function escapingLinks(repoDir: string, rev: string): Promise<string[]> {
  return linksLeavingTree(await treeLinks(repoDir, rev));
}
