import "server-only";
import path from "node:path";
import { dataDir } from "@/os/data-dir";
import { listStores } from "@/lib/specs/stores";
import type { DirtyTree } from "./repo-dirt";

// WHICH git working trees a `run_command` is watched against.
//
// It used to be one: BOS's own checkout. But `data/` is gitignored there, so an
// edit under `data/user-apps` produced zero porcelain lines and the guard saw
// nothing — while that is exactly where an INSTALLED item lives (install is a
// symlink, `data/system/<id>` -> `data/user-apps/items/<id>`, 035). Seventy-four
// commands edited an item in place that way; the guard built to catch this
// class reported none of them, and the dirt surfaced hours later as a promote
// whose merge refused.
//
// The rule, so this does not have to be re-derived next time: **watch every
// tree a promote merges into.** Those are the trees where uncommitted work is
// both invisible and consequential. Read-only stores are not watched — nothing
// merges into them, so the warning's claim would not be true of them.
//
// Kept out of repo-dirt.ts on purpose: that module is pure so the attribution
// rule can be tested on its own, and this one reads the filesystem.

export type WatchedTree = Pick<DirtyTree, "root" | "label" | "kind">;

export async function watchedTrees(): Promise<WatchedTree[]> {
  const trees: WatchedTree[] = [
    { root: process.cwd(), label: process.cwd(), kind: "source" },
    { root: path.join(dataDir(), "user-apps"), label: "data/user-apps", kind: "coupled" },
  ];
  // Every item store shares the user-apps repo, so this list is deduped by root
  // rather than by store — otherwise one `git status` would run per installed
  // item, on the same tree, for every command.
  for (const store of await listStores()) {
    if (!store.writable) continue;
    trees.push({ root: store.repoRoot, label: `spec store ${store.id}`, kind: "coupled" });
  }
  const seen = new Set<string>();
  return trees.filter((t) => !seen.has(t.root) && seen.add(t.root));
}
