#!/usr/bin/env node
// 071 — the one-time move of `data/user-apps` to
// `data/user-marketplaces/user-apps`, across canonical data AND every data
// clone and code worktree.
//
// ONE implementation, plain Node (fs + git, no BOS imports), so both callers
// run the same code: the Supervisor at startup (it owns canonical data, clones
// and worktrees — tools/supervisor/supervisor.mjs), and a human with
//
//     node tools/migrate/071-user-marketplaces.mjs [canonicalData] [clonesDir] [worktreesDir]
//
// when BOS is run without a Supervisor (BOS's boot refuses on the legacy
// layout and names this command rather than carry a second copy).
//
// NO PRECONDITION on open branches (071 Clarify Q2). An open branch's mounted
// worktree is moved and its git links repaired like everything else; refusing
// would leave BOS running with every app of the user's read as third-party —
// nothing special-cases the old path any more — until the branches were
// closed.
//
// EVERY STEP IS IDEMPOTENT ON ITS OWN, and every run runs all of them. A run
// that failed half way (a clone it could not write) is finished by the next
// one; a "nothing to do if canonical already moved" shortcut would leave that
// clone legacy forever.
//
// The id is kept: `user-apps`. Remote configs are tagged with a repository's
// GitFS id (src/lib/gitops/remote-config.ts), and the marketplace's GitFS id is
// its folder name, so its remotes keep resolving.

import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const LEGACY = "user-apps";
const WRITABLE_DIR = "user-marketplaces";
const ID = "user-apps";

async function git(args, cwd) {
  const { stdout } = await exec("git", args, { cwd });
  return stdout.trim();
}

async function lstatOrNull(p) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

async function dirsIn(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((e) => e.isDirectory() && !e.name.endsWith(".provisioning")).map((e) => path.join(dir, e.name));
}

/** Every `<root>/bos/<name>` directory — the layout clones and code worktrees
 *  share (tools/supervisor/lib/config.mjs). */
async function branchDirs(root) {
  return root ? dirsIn(path.join(root, "bos")) : [];
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : null;
}

/** Replace a symlink atomically: a new link beside it, renamed over it. */
async function replaceLink(link, target) {
  const tmp = `${link}.071-${process.pid}`;
  await fs.rm(tmp, { force: true });
  await fs.symlink(target, tmp, "dir");
  await fs.rename(tmp, link);
}

/**
 * Point every install link (`<dataDir>/system/<id>`) that leads into one of the
 * `moves` (`{ from, to }`, absolute directories) at the same place under `to`.
 * An absolute link stays absolute; a relative one stays relative to its own
 * directory. Links leading anywhere else are left alone.
 *
 * Exported for 071's `app_move`, whose "relink clones" step is the same
 * operation for one item.
 */
export async function relinkItems({ dataDirs, moves, log = () => {} }) {
  let count = 0;
  for (const dataDir of dataDirs) {
    const system = path.join(dataDir, "system");
    let entries;
    try {
      entries = await fs.readdir(system, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    for (const e of entries) {
      if (!e.isSymbolicLink()) continue;
      const link = path.join(system, e.name);
      const raw = await fs.readlink(link);
      const target = path.resolve(system, raw);
      for (const { from, to } of moves) {
        // The folder itself counts: a moved ITEM's link points at exactly it.
        const rel = target === path.resolve(from) ? "" : inside(from, target);
        if (rel === null) continue;
        const next = path.join(to, rel);
        await replaceLink(link, path.isAbsolute(raw) ? next : path.relative(system, next));
        log(`relinked ${link} -> ${next}`);
        count++;
        break;
      }
    }
  }
  return count;
}

/** Move `<dir>/user-apps` to `<dir>/user-marketplaces/user-apps`. Refuses when
 *  both exist: which one is real is not this migration's guess to make.
 *  `canonicalFrom`/`canonicalTo` are canonical data's old and new location, for
 *  a link that pointed at the old one. */
async function moveOne(dir, step, log, { canonicalFrom, canonicalTo }) {
  const from = path.join(dir, LEGACY);
  const to = path.join(dir, WRITABLE_DIR, ID);
  const st = await lstatOrNull(from);
  if (!st) return null;
  if (await lstatOrNull(to)) {
    throw new Error(`071 migration, ${step}: both ${from} and ${to} exist — resolve by hand which one is the user's marketplace.`);
  }
  if (st.isSymbolicLink()) {
    // A LINK is moved as a link, never deleted: canonical's can lead to a
    // checkout of the user's own outside the data dir (`data/user-apps ->
    // ../../bos-marketplace`) — deleting it orphaned their whole marketplace —
    // and a data clone's, copied by `cp -a`, can lead to canonical's. It keeps
    // what it resolves to; one that resolved to canonical's OLD place resolves
    // to its new one. Absolute, so the `cp -a` that makes a data clone copies a
    // link that still resolves from there.
    const resolvedTarget = path.resolve(dir, await fs.readlink(from));
    const target = resolvedTarget === canonicalFrom ? canonicalTo : resolvedTarget;
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.symlink(target, to, "dir");
    await fs.rm(from);
    log(`${step}: moved link ${from} -> ${to} (to ${target})`);
    return { kind: "link", from, to };
  }
  try {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);
  } catch (err) {
    throw new Error(`071 migration, ${step}: could not move ${from} to ${to}: ${err?.message || err}`, { cause: err });
  }
  // A mounted branch worktree has a `.git` FILE pointing back at the main
  // repository's admin dir; a plain copy has a `.git` directory (or none).
  const dotGit = await lstatOrNull(path.join(to, ".git"));
  log(`${step}: moved ${from} -> ${to}`);
  return { kind: dotGit?.isFile() ? "worktree" : "dir", from, to };
}

/**
 * Run every step. Returns `{ changed }` — false when there was nothing left to
 * migrate. Throws on the first failing step, naming it; nothing done before it
 * is undone, and the next run picks up from there.
 */
export async function migrateUserMarketplaces({ canonicalData, clonesDir, worktreesDir, log = () => {} }) {
  let changed = false;
  const repo = path.join(canonicalData, WRITABLE_DIR, ID);

  // 1. Canonical.
  const canonical = { canonicalFrom: path.join(canonicalData, LEGACY), canonicalTo: repo };
  const canonicalMove = await moveOne(canonicalData, "canonical data", log, canonical);
  if (canonicalMove) changed = true;

  // 2. Every data clone.
  const clones = await branchDirs(clonesDir);
  const worktrees = [];
  for (const clone of clones) {
    const moved = await moveOne(clone, `data clone ${clone}`, log, canonical);
    if (moved) changed = true;
    if (moved?.kind === "worktree") worktrees.push(moved.to);
  }

  // 3. Git's links between the moved repository and its moved worktrees, in
  //    both directions. `repair` with the new paths fixes each worktree's
  //    `.git` file and the main repo's record of it; then whatever the main
  //    repo still lists at a path that no longer exists is pruned.
  if ((await lstatOrNull(path.join(repo, ".git")))?.isDirectory()) {
    if (canonicalMove || worktrees.length) {
      try {
        await git(["worktree", "repair", ...worktrees], repo);
        await git(["worktree", "prune"], repo);
      } catch (err) {
        throw new Error(`071 migration, repairing git worktrees of ${repo}: ${err?.stderr || err?.message || err}`, { cause: err });
      }
      log(`repaired ${worktrees.length} worktree(s) of ${repo}`);
    }
  }

  // 4. Install links — canonical's, and every clone's, which may point into
  //    their own mount or (copied byte for byte) into canonical.
  const canonicalPair = { from: path.join(canonicalData, LEGACY), to: repo };
  const relinked = await relinkItems({
    dataDirs: [canonicalData, ...clones],
    moves: [canonicalPair, ...clones.map((c) => ({ from: path.join(c, LEGACY), to: path.join(c, WRITABLE_DIR, ID) }))],
    log,
  });
  if (relinked) changed = true;

  // 5. Branch scopes: a marketplace-item scope now names its marketplace.
  const scopesFile = path.join(canonicalData, "system", "branch-scopes.json");
  let raw;
  try {
    raw = await fs.readFile(scopesFile, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (raw !== undefined) {
    let scopes;
    try {
      scopes = JSON.parse(raw);
    } catch (err) {
      throw new Error(`071 migration, branch scopes: ${scopesFile} is not valid JSON (${err.message}); fix it by hand.`, { cause: err });
    }
    let n = 0;
    for (const scope of Object.values(scopes)) {
      if (scope?.kind === "marketplace-item" && !scope.marketplaceId) {
        scope.marketplaceId = ID;
        n++;
      }
    }
    if (n) {
      const tmp = `${scopesFile}.071-${process.pid}`;
      await fs.writeFile(tmp, JSON.stringify(scopes, null, 2) + "\n", "utf8");
      await fs.rename(tmp, scopesFile);
      log(`gave ${n} marketplace-item branch scope(s) marketplaceId "${ID}"`);
      changed = true;
    }
  }

  // 6. Code worktrees: the old convenience link `<wt>/data/user-apps` points at
  //    a path that no longer exists. Provisioning makes the new one.
  for (const wt of await branchDirs(worktreesDir)) {
    const link = path.join(wt, "data", LEGACY);
    if ((await lstatOrNull(link))?.isSymbolicLink()) {
      await fs.rm(link);
      log(`removed stale link ${link}`);
      changed = true;
    }
  }

  return { changed };
}

// Run directly: `node tools/migrate/071-user-marketplaces.mjs [canonicalData] [clonesDir] [worktreesDir]`.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const repo = process.cwd();
  const canonicalData = path.resolve(process.argv[2] ?? process.env.BOS_CANONICAL_DATA ?? process.env.BOS_DATA_DIR ?? path.join(repo, "data"));
  const clonesDir = path.resolve(process.argv[3] ?? process.env.BOS_DATA_CLONES ?? path.join(repo, "bos-data-clones"));
  const worktreesDir = path.resolve(process.argv[4] ?? process.env.BOS_WORKTREES ?? path.join(repo, "bos-worktrees"));
  migrateUserMarketplaces({ canonicalData, clonesDir, worktreesDir, log: (m) => console.log(m) }).then(
    ({ changed }) => console.log(changed ? "071 migration: done." : "071 migration: nothing to do."),
    (err) => {
      console.error(err.message);
      process.exitCode = 1;
    },
  );
}
