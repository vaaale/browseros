import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { writeFileAtomic } from "@/os/atomic-write";
import { jailResolveReal, linkResolvesWithin, realLocation } from "@/os/path-jail";
import { orAbsent, pathExists } from "@/os/path-exists";
import { listStores, getStore, STORE_MANIFEST, PROJECT_MANIFEST, type SpecStore } from "@/lib/specs/stores";
import { ITEM_STORE_PREFIX } from "@/lib/specs/item-stores";
import { commitOnSave, readFileAtBranch } from "@/lib/specs/store-git";
import { ensureStoresOnce } from "@/lib/specs/seed";
import { supervisorEnabled, supervisorBeginOrThrow, forgetBranch } from "@/lib/devharness/supervisor";
import { logger } from "@/lib/logging/server-logger";
import { searchTerms, lineMatchesTerms } from "./text-search";
import { getBranchScope } from "@/lib/specs/branch-scope";
import { writableRoot } from "@/lib/marketplace/writable";
import {
  assertFeatureBranch,
  branchReadRoot,
  BranchRequiredError,
  prepareStoreWrite,
  routedStore,
  StoreNotOnBranchError,
  StoreReadOnlyError,
  storeWriteRefusal as gateRefusal,
  type RouteEnv,
  type WriteTarget,
} from "@/lib/specs/branch-route";

// The refusal a write with no branch meets — defined with the rest of the gate
// (branch-route.ts) and re-exported here, where callers have always found it.
export { BranchRequiredError };

const COMPONENT = "dev-spec-fs";

// Multi-root spec filesystem (018-external-spec-store). A spec-fs path is
// `<storeId>/<relPath>`: the first segment selects a discovered spec store and
// the remainder is jailed to that store's root. Reads span all stores; a write to
// a non-writable store is refused.
//
// Branch coupling (020): every op takes an optional SpecCtx.branch — the SAME
// feature branch used for BOS's own source code. Where that branch's copy of a
// directory-scanned store is — the Supervisor's mount
// (`<codeWorktree>/specs/<storeId>`), a project's workspace, or without a
// Supervisor a worktree of the store on the branch — is decided by
// src/lib/specs/branch-route.ts, the ONE route the VFS's `/Specs` door
// (src/os/fs/spec-fs.ts) takes too; so is the write gate. A write always lands
// on the branch, never on the store's default branch. There is no separate
// per-Project git-activation mechanism (retired) — `user-specs` writes require
// a real feature branch precisely because a genuine BOS customization
// eventually needs code, and the spec should travel with it; `bos-system-specs`
// is never writable at all, branch or not.
//
// Item-owned stores (`owner: "item"`) obey the SAME rule, via the same feature
// branch. Their content lives in one of the user's marketplaces, which is a
// coupled repo (the Supervisor mounts the branch's marketplace on the feature
// branch at `<previewDataDir>/user-marketplaces/<id>`), so an item's spec
// travels with its app/service code and with BOS's own source, and promotes or
// discards as one operation. The mount root differs from a directory-scanned
// store's — a marketplace is a different repo from the
// `<codeWorktree>/specs/<storeId>` mounts — which is
// the ONLY reason item stores get their own resolver (branchItemStoreRoot)
// rather than a separate policy. The former app-candidate mechanism, a second
// in-place branch scheme over the same repo, is retired.


const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_RESULTS = 200;
const SEARCH_TEXT_EXT = new Set([".md", ".markdown", ".txt", ".json", ".yml", ".yaml"]);

/** Context threaded through every spec op. `branch` (a `bos/*` feature branch)
 *  routes reads and writes to that branch's provisioned worktree spec store. */
export interface SpecCtx {
  branch?: string;
}

// A store's root inside its branch mount is `store.repoOffset`, recorded at
// DISCOVERY (stores.ts) — never derived here.
//
// It was briefly derived as `path.relative(store.repoRoot, store.root)`, which
// is wrong for any store reached by SYMLINK: `root` is then the link
// (`data/specs/<id>`) while `repoRoot` is the real path, so the relative path
// between them walks out of the data dir and back — `../../specs/police-mcp`.
// Joined onto a mount sitting at the same depth it cancelled out exactly, so a
// spec write landed at the repository ROOT: right content, wrong place, no
// error. Found by 050 T017's diff, which is the only thing that would have.

/** No store has this id — in particular an item store uninstalled since the
 *  listing a caller is working from. A class, so a caller holding such a
 *  listing can tell that one case apart (pipeline.ts) from any other failure. */
export class UnknownSpecStore extends Error {
  constructor(readonly storeId: string) {
    super(`Unknown spec store "${storeId}". Prefix paths with a store id (e.g. "bos-system-specs/...").`);
    this.name = "UnknownSpecStore";
  }
}

/** `branch` does not couple the marketplace this item lives in, so the item's
 *  store is not part of this branch's work at all.
 *
 *  A DISTINCT type, because this is the one case that is not a failure. Since
 *  branch coupling became scoped (a `bos-core` branch takes BOS's source and
 *  user-specs; a `repository` branch takes only that repository; a
 *  `marketplace-item` branch takes ONE marketplace, 071), a branch that never
 *  touches this item's marketplace legitimately has no mount of it — and the
 *  tree read it unconditionally, so opening Build Studio on a bos-core branch
 *  failed to load the ENTIRE sidebar over one store that was never supposed to
 *  be there.
 *
 *  Callers that can sensibly fall back to base catch THIS and nothing else, so
 *  a genuine mount failure (EACCES, a half-provisioned worktree) still travels
 *  as the error it is instead of being read as "no item specs here". */
export class MarketplaceNotCoupled extends Error {
  constructor(
    readonly branch: string,
    readonly storeId: string,
    readonly cause_: string,
  ) {
    super(`The marketplace of item store "${storeId}" is not coupled to branch "${branch}" (${cause_}); it is not on this branch.`);
    this.name = "MarketplaceNotCoupled";
  }
}

/** An ITEM-owned store's root on a feature branch: the item's spec folder
 *  inside the branch's marketplace worktree, which the Supervisor mounts in the
 *  preview's data clone. Throws rather than returning null for the same reason
 *  a directory-scanned store's branch route does (branch-route.ts) — a caller that passed a
 *  branch wants THAT branch's content, and quietly resolving to the base
 *  checkout would write onto the live default branch with no indication
 *  anything went wrong. */
async function branchItemStoreRoot(branch: string, store: SpecStore): Promise<string> {
  if (!store.id.startsWith(ITEM_STORE_PREFIX) || !store.marketplaceId) {
    // Guards the slice below: a non-item store would silently yield a
    // truncated, wrong item directory rather than an error.
    throw new Error(`branchItemStoreRoot: "${store.id}" is not an item-owned store.`);
  }
  // The branch couples ONE marketplace (its scope) — an item in another is not
  // on this branch, which is the normal case, not a failure.
  const scope = await getBranchScope(branch);
  if (scope?.kind !== "marketplace-item") {
    throw new MarketplaceNotCoupled(branch, store.id, scope ? `the branch is for ${scope.kind}` : "no scope recorded");
  }
  if (scope.marketplaceId !== store.marketplaceId) {
    throw new MarketplaceNotCoupled(branch, store.id, `the branch couples ${scope.marketplaceId}, the item lives in ${store.marketplaceId}`);
  }
  const { dataDir } = await supervisorBeginOrThrow(branch);
  if (!dataDir) {
    throw new Error(`Supervisor returned no data clone for branch "${branch}"; cannot resolve item store "${store.id}" on it.`);
  }
  const mount = path.join(writableRoot(dataDir), scope.marketplaceId);
  if (!(await pathExists(mount))) {
    // The DATA CLONE being gone is a discarded branch, and the remembered
    // answer is stale. The marketplace the scope names not being mounted in a
    // clone that IS there is a real provisioning failure — not "not coupled".
    if (!(await pathExists(dataDir))) forgetBranch(branch);
    logger().warn(COMPONENT, "the branch's marketplace is not mounted", { branch, storeId: store.id, mount });
    throw new Error(`Marketplace "${scope.marketplaceId}" is not mounted for branch "${branch}" (${mount}); item store "${store.id}" cannot be resolved on it.`);
  }
  // The item's spec folder ON THE BRANCH (087): `spec/`, or its method's own.
  const itemDir = path.join(mount, "items", store.id.slice(ITEM_STORE_PREFIX.length));
  const { itemSpecFolder } = await import("@/system/items/spec-folder");
  const root = path.join(itemDir, await itemSpecFolder(itemDir));
  logger().debug(COMPONENT, "resolved item store on branch", { branch, storeId: store.id, root });
  return root;
}

export interface SpecEntry {
  name: string;
  /** Store-prefixed path, e.g. "bos-system-specs/001-build-studio/spec.md". */
  path: string;
  type: "dir" | "file";
  size: number;
}

function splitStorePath(p: string): { storeId: string; rel: string } {
  const norm = path.posix.normalize((p ?? "").replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!norm || norm === ".") return { storeId: "", rel: "" };
  const [storeId, ...rest] = norm.split("/");
  return { storeId: storeId || "", rel: rest.join("/") };
}

/** The store a store-prefixed path names, and the path within it. Discovery
 *  only — no routing. */
async function findStore(p: string, ctx?: SpecCtx): Promise<{ store: SpecStore; rel: string }> {
  await ensureStoresOnce();
  const { storeId, rel } = splitStorePath(p);
  // Base first, and only then the branch. A branch-widened lookup asks the
  // Supervisor where that branch's data clone is (an HTTP round trip), and
  // every read of every installed store would pay for it — so the cost lands
  // only on the case that needs it: an app created ON the branch, which appears
  // in no base listing at all and would otherwise be "Unknown spec store".
  const store = (await getStore(storeId)) ?? (ctx?.branch ? await getStore(storeId, ctx.branch) : undefined);
  if (!store) throw new UnknownSpecStore(storeId);
  return { store, rel };
}

/** `rel` under `root`, through the one jail (src/os/path-jail.ts) — the same
 *  one the /Specs door's LocalFS uses: by text AND by real location, so a link
 *  planted in a store (or a registered project's repo) cannot reach a host
 *  file. `entry`: the op acts on the entry itself (remove, either side of a
 *  rename) and never follows it, so a planted link can be removed. */
function jailed(root: string, rel: string, p: string, entry = false): Promise<string> {
  return jailResolveReal(root, rel, { what: "store root", where: p, entry });
}

/** Where an op on `p` resolves when it does not write (`opts.entry`: see
 *  `jailed`). Where a READ of `p` resolves. A directory-scanned store goes through the
 *  shared route (branch-route.ts `branchReadRoot`): its branch copy, or base
 *  when the branch has none of it to offer — and a FAILURE, never base, when
 *  the copy should be there and is not. An item-owned store routes to the
 *  branch's marketplace worktree, NOT to `<codeWorktree>/specs/<id>` — a
 *  marketplace is a different repo from the spec-store mounts — which is why it
 *  has its own resolver (branchItemStoreRoot); without a Supervisor an item's
 *  data root is this process's own (003 FR-025), so its base. */
async function resolveInStore(
  p: string,
  ctx?: SpecCtx,
  opts: { entry?: boolean } = {},
): Promise<{ store: SpecStore; rel: string; abs: string; root: string }> {
  const { store, rel } = await findStore(p, ctx);
  let root = store.root;
  if (store.owner === "item") {
    if (ctx?.branch) {
      assertFeatureBranch(ctx.branch);
      if (supervisorEnabled()) root = await branchItemStoreRoot(ctx.branch, store);
    }
  } else {
    const gitRoot = await branchReadRoot(routedStore(store), ctx?.branch);
    // The branch copy is the store's REPO: descend its offset (`specs/`,
    // `openspec/` for a registered repository; nothing for a store that IS it).
    if (gitRoot) root = path.join(gitRoot, store.repoOffset);
  }
  return { store, rel, abs: await jailed(root, rel, p, opts.entry), root };
}

/** Where a WRITE of `targets` (store-prefixed) lands — through the shared
 *  write preparation (branch-route.ts `prepareStoreWrite`): the gate, the
 *  branch copy, the Project rule, the frozen sections. Every write here goes
 *  through this, so no door is left open. */
async function resolveForWrite(
  targets: Array<{ path: string; kind: WriteTarget["kind"] }>,
  ctx?: SpecCtx,
): Promise<{ store: SpecStore; root: string; at: Array<{ rel: string; abs: string }> }> {
  const found = await Promise.all(targets.map((t) => findStore(t.path, ctx)));
  const store = found[0].store;
  if (found.some((f) => f.store.id !== store.id)) throw new Error("Cannot rename a spec file across two different stores.");
  const { contentRoot } = await prepareStoreWrite(
    routedStore(store),
    ctx?.branch,
    found.map((f, i) => ({ rel: f.rel, kind: targets[i].kind })),
    writeRoute(store),
  );
  // A remove, and both sides of a rename, act on the ENTRY (never follow it).
  const entry = (k: WriteTarget["kind"]) => k === "existing" || k === "like-source";
  const at = await Promise.all(
    found.map(async (f, i) => ({ rel: f.rel, abs: await jailed(contentRoot, f.rel, targets[i].path, entry(targets[i].kind)) })),
  );
  return { store, root: contentRoot, at };
}

/** An item-owned store's branch copy is the item's folder in the branch's
 *  marketplace mount; without a Supervisor, its base (003 FR-025). Every other
 *  store takes the shared route as is. */
function writeRoute(store: SpecStore): RouteEnv & { route?: (branch: string) => Promise<{ gitRoot: string; contentRoot: string }> } {
  if (store.owner !== "item") return {};
  return {
    route: async (b) => {
      const root = supervisorEnabled() ? await branchItemStoreRoot(b, store) : store.root;
      return { gitRoot: root, contentRoot: root };
    },
  };
}

/** Resolve a store-prefixed path to its real absolute path on disk — for
 *  external callers that need a path to hand to a SEPARATE process (e.g. the
 *  headless Developer harness's own filesystem tools), not this module's own
 *  read/write API. Honors the same item-store / branch-worktree routing as
 *  every other op (resolveInStore). */
export async function resolveAbsolutePath(p: string, ctx?: SpecCtx): Promise<string> {
  const { abs } = await resolveInStore(p, ctx);
  return abs;
}

/** Resolve a store-prefixed path to its store + relative path WITHOUT any
 *  session/branch ROUTING — for callers that need the store's own repo root
 *  regardless of which Project session (if any) is active, e.g. history
 *  browsing (037-project-layer), which reads the store's FULL git history
 *  across every branch, not just the currently active worktree.
 *
 *  `branch` widens DISCOVERY only, and the distinction matters: not routing the
 *  root is the point of this function, but an app created on a feature branch
 *  has no base record to be found at all, so without it the store simply does
 *  not exist. A live delegation died on exactly that —
 *  `specPath: "item-follow-the-money"` -> `Unknown spec store` — at the
 *  `implement` step of the app the same session had just written. */
export async function resolveStoreRoot(p: string, branch?: string): Promise<{ store: SpecStore; rel: string }> {
  await ensureStoresOnce();
  const { storeId, rel } = splitStorePath(p);
  const store = (await getStore(storeId)) ?? (branch ? await getStore(storeId, branch) : undefined);
  if (!store) throw new UnknownSpecStore(storeId);
  return { store, rel };
}

/** The active stores as top-level entries (a bare listDir("") lists them).
 *
 *  Branch-aware, because an app created on a feature branch is a store that
 *  exists only there — listing the roots without it showed every store EXCEPT
 *  the one just created, which reads as "it was not created". */
export async function listStoreEntries(ctx?: SpecCtx): Promise<SpecEntry[]> {
  await ensureStoresOnce();
  const stores = await listStores(ctx?.branch);
  return stores.map((s) => ({ name: s.id, path: s.id, type: "dir" as const, size: 0 }));
}

export async function listDir(p = "", ctx?: SpecCtx): Promise<SpecEntry[]> {
  const { storeId } = splitStorePath(p);
  if (!storeId) return listStoreEntries(ctx);
  const { store, rel, abs } = await resolveInStore(p, ctx);
  // A directory that is not there lists as empty; one that cannot be read is
  // an error (tests/specs/spec-fs-failures.test.ts).
  const names = (await orAbsent(fs.readdir(abs, { withFileTypes: true }))) ?? [];
  const out: SpecEntry[] = [];
  for (const d of names) {
    if (d.name.startsWith(".") || d.name === STORE_MANIFEST || d.name === PROJECT_MANIFEST) continue;
    const childRel = path.posix.join(rel, d.name);
    const childPath = path.posix.join(store.id, childRel);
    // Gone since the readdir: size 0, like any file that is not there.
    const size = d.isFile() ? ((await orAbsent(fs.stat(path.join(abs, d.name))))?.size ?? 0) : 0;
    out.push({ name: d.name, path: childPath, type: d.isDirectory() ? "dir" : "file", size });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

export async function exists(p: string, ctx?: SpecCtx): Promise<boolean> {
  let abs: string;
  try {
    ({ abs } = await resolveInStore(p, ctx));
  } catch (err) {
    // A path in no store exists nowhere; every other failure — a path that
    // escapes its store, a branch mount that is not up — is an error.
    if (err instanceof UnknownSpecStore) return false;
    throw err;
  }
  return pathExists(abs);
}

export async function readFile(p: string, ctx?: SpecCtx): Promise<string> {
  const { store, rel, abs } = await resolveInStore(p, ctx);
  const buf = await fs.readFile(abs);
  if (buf.byteLength > MAX_READ_BYTES) {
    return buf.subarray(0, MAX_READ_BYTES).toString("utf8") + `\n…[truncated at ${MAX_READ_BYTES} bytes of ${store.id}/${rel}]`;
  }
  return buf.toString("utf8");
}

/** THE store write gate: a writable store, and a feature branch active
 *  (branch-route.ts) — for a write into a store's repository that does not go
 *  through this module's own writes: a method's runtime install (079), which
 *  writes where the work's code lives. */
export function assertStoreWritable(store: SpecStore, ctx?: SpecCtx): void {
  const refusal = storeWriteRefusal(store, ctx);
  if (refusal) throw refusal;
}

/** Why the gate would refuse a write, or undefined when it would pass — for a
 *  caller that reports writability rather than writing. */
export function storeWriteRefusal(store: SpecStore, ctx?: SpecCtx): Error | undefined {
  return gateRefusal(store, ctx?.branch);
}

/** A store and its root as the given branch sees it — the same routing every
 *  READ uses (`resolveInStore`). Not for a writer: see storeWriteRootOn. */
export async function storeRootOn(storeId: string, ctx?: SpecCtx): Promise<{ store: SpecStore; root: string }> {
  const { store, root } = await resolveInStore(storeId, ctx);
  return { store, root };
}

/** Where a WRITE beside a store lands — for a caller that writes into a
 *  store's repository without going through this module's own writes (079: a
 *  method's runtime at a repository's root, written with `fs`). The same gate
 *  and route as every spec write (branch-route.ts `prepareStoreWrite`): the
 *  branch's copy, never base. When the gate refuses — a read-only store, no
 *  branch, a store the branch does not couple — the refusal is returned rather
 *  than thrown, beside the root a READ would see, for a caller that reports
 *  writability before writing. Any other failure throws. */
export async function storeWriteRootOn(storeId: string, ctx?: SpecCtx): Promise<{ store: SpecStore; root: string; refusal?: Error }> {
  const { store } = await findStore(storeId, ctx);
  try {
    const { contentRoot } = await prepareStoreWrite(routedStore(store), ctx?.branch, [], writeRoute(store));
    return { store, root: contentRoot };
  } catch (err) {
    if (err instanceof StoreReadOnlyError || err instanceof BranchRequiredError || err instanceof StoreNotOnBranchError) {
      return { store, root: (await resolveInStore(storeId, ctx)).root, refusal: err };
    }
    // An item whose marketplace the branch does not couple: not on it, so its
    // content is base's (003 FR-023) — and it cannot be written there.
    if (err instanceof MarketplaceNotCoupled) return { store, root: store.root, refusal: err };
    throw err;
  }
}

/** A store-relative path re-expressed relative to the store's GIT REPO root
 *  (`store.repoRoot`). Identity for a directory-scanned store, which is its own
 *  repo root; for an item-owned store it prefixes `items/<id>/spec/`, since
 *  that store's root is a subdirectory of its marketplace repo. Every
 *  git surface that addresses a path by REPO — `git log -- <path>`, and
 *  `git show <ref>:<path>`, which resolves against the repo root rather than
 *  the cwd — must go through this instead of using the store-relative path.
 *
 *  `repoOffset`, recorded at discovery — NOT `path.relative(repoRoot, root)`,
 *  which is the same trap resolveInStore's mount join fell into above. For a
 *  store reached by SYMLINK (every registered repository: `data/specs/<id>` ->
 *  `<repo>/openspec`) `root` is the link and `repoRoot` the real path, so the
 *  relative path between them walks out of the data dir and back —
 *  `../../specs/fpsoffice/changes/…`. `git show <ref>:<that>` fails, and the
 *  Build Studio viewer reports it as `Could not load "<store>/<path>"`, which
 *  reads as a missing file rather than a mis-resolved one. */
export function storeRepoRelative(store: SpecStore, rel: string): string {
  const joined = path.posix.join(store.repoOffset.split(path.sep).join("/"), rel.replace(/\\/g, "/"));
  // `path.posix.join("", "")` is "."; the whole repo IS the store there, and
  // callers (history's `git log -- <path>`) already read "" as "no pathspec".
  return joined === "." ? "" : joined;
}

/** Read a file's content at a draft branch of its store (no checkout). */
export async function readFileAt(p: string, branch: string): Promise<string> {
  const { store, rel } = await resolveInStore(p);
  return readFileAtBranch(store.repoRoot, branch, storeRepoRelative(store, rel));
}

export async function writeFile(p: string, content: string, ctx?: SpecCtx): Promise<string> {
  const { store, root, at: [{ rel, abs }] } = await resolveForWrite([{ path: p, kind: "file" }], ctx);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await writeFileAtomic(abs, content ?? "");
  await commitOnSave(root, `spec: write ${rel}`);
  return `${store.id}/${rel}`;
}

/** Delete a spec file or folder (gated the same as a write). */
export async function remove(p: string, ctx?: SpecCtx): Promise<void> {
  const { root, at: [{ rel, abs }] } = await resolveForWrite([{ path: p, kind: "existing" }], ctx);
  await fs.rm(abs, { recursive: true, force: false });
  await commitOnSave(root, `spec: remove ${rel}`);
}

/** Rename/move a spec file within the same store (gated the same as a write). */
export async function rename(fromP: string, toP: string, ctx?: SpecCtx): Promise<string> {
  const { store, root, at: [from, to] } = await resolveForWrite(
    [
      { path: fromP, kind: "existing" },
      { path: toP, kind: "like-source" },
    ],
    ctx,
  );
  await fs.mkdir(path.dirname(to.abs), { recursive: true });
  await fs.rename(from.abs, to.abs);
  await commitOnSave(root, `spec: rename ${from.rel} -> ${to.rel}`);
  return `${store.id}/${to.rel}`;
}

/** Replace the single occurrence of `find` with `replace` in a spec artifact. */
export async function editFile(p: string, find: string, replace: string, ctx?: SpecCtx): Promise<string> {
  const { store, root, at: [{ rel, abs }] } = await resolveForWrite([{ path: p, kind: "file" }], ctx);
  const src = await fs.readFile(abs, "utf8");
  const idx = src.indexOf(find);
  if (idx === -1) throw new Error(`The search text was not found in ${store.id}/${rel}.`);
  if (src.indexOf(find, idx + find.length) !== -1) {
    throw new Error(`The search text appears more than once in ${store.id}/${rel}; add surrounding context to make it unique.`);
  }
  await writeFileAtomic(abs, src.slice(0, idx) + (replace ?? "") + src.slice(idx + find.length));
  await commitOnSave(root, `spec: edit ${rel}`);
  return `${store.id}/${rel}`;
}

export interface SpecHunk {
  find: string;
  replace: string;
}

/** Apply an ORDERED list of unique find/replace hunks to a spec artifact in ONE
 *  atomic write. Hunks apply sequentially (a later hunk sees earlier results);
 *  each `find` must occur exactly once at the moment it applies. If ANY hunk
 *  fails to match uniquely, NOTHING is written — a bad patch never leaves a
 *  partial edit. This is the surgical alternative to a wholesale writeFile. */
export async function patchFile(p: string, hunks: SpecHunk[], ctx?: SpecCtx): Promise<string> {
  const { store, root, at: [{ rel, abs }] } = await resolveForWrite([{ path: p, kind: "file" }], ctx);
  if (!Array.isArray(hunks) || hunks.length === 0) {
    throw new Error("patch requires at least one { find, replace } hunk.");
  }
  let src = await fs.readFile(abs, "utf8");
  for (let i = 0; i < hunks.length; i++) {
    const find = hunks[i]?.find ?? "";
    const replace = hunks[i]?.replace ?? "";
    if (!find) throw new Error(`Hunk ${i + 1}: "find" must be non-empty.`);
    const idx = src.indexOf(find);
    if (idx === -1) throw new Error(`Hunk ${i + 1}: search text was not found in ${store.id}/${rel}.`);
    if (src.indexOf(find, idx + find.length) !== -1) {
      throw new Error(
        `Hunk ${i + 1}: search text appears more than once in ${store.id}/${rel}; add surrounding context to make it unique.`,
      );
    }
    src = src.slice(0, idx) + replace + src.slice(idx + find.length);
  }
  await writeFileAtomic(abs, src);
  await commitOnSave(root, `spec: patch ${rel}`);
  return `${store.id}/${rel}`;
}

// 045 FR-011 removed TEMPLATES_ROOT / resolveTemplate / readTemplate /
// listTemplates from here. They hardcoded BOS's own `.specify/templates` as
// THE template root, which is exactly the assumption that made spec-kit
// unswappable — an installed pack had nowhere to put its own templates.
// Templates are now mounted per pack at /Methods/<id>/templates
// (spec-mount.ts) and reached through the ordinary VFS. All four had zero
// callers repo-wide at the time of removal.

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

/** Search text files across all stores (or one store subtree via `dir`). */
export async function search(query: string, opts?: { dir?: string; caseSensitive?: boolean; branch?: string }): Promise<SearchHit[]> {
  if (!query) return [];
  await ensureStoresOnce();
  const terms = searchTerms(query, opts?.caseSensitive);
  if (!terms.length) return [];
  const hits: SearchHit[] = [];
  const ctx = opts?.branch ? { branch: opts.branch } : undefined;

  /** `realRoot`: the real location of the store root the walk is jailed to —
   *  a linked file is read only when it resolves inside it (a linked
   *  directory is never descended into). */
  async function walk(absDir: string, relPath: string, realRoot: string): Promise<void> {
    if (hits.length >= MAX_SEARCH_RESULTS) return;
    const entries = await orAbsent(fs.readdir(absDir, { withFileTypes: true }));
    if (!entries) return; // removed while the search walked
    for (const e of entries) {
      if (hits.length >= MAX_SEARCH_RESULTS) return;
      if (e.name.startsWith(".")) continue;
      const childRel = path.posix.join(relPath, e.name);
      if (e.isDirectory()) {
        await walk(path.join(absDir, e.name), childRel, realRoot);
      } else if (SEARCH_TEXT_EXT.has(path.extname(e.name))) {
        if (e.isSymbolicLink() && !(await linkResolvesWithin(path.join(absDir, e.name), realRoot))) continue;
        const content = await orAbsent(fs.readFile(path.join(absDir, e.name), "utf8"));
        if (content === undefined) continue; // removed while the search walked
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lineMatchesTerms(lines[i], terms, opts?.caseSensitive)) {
            hits.push({ path: childRel, line: i + 1, text: lines[i].trim().slice(0, 200) });
            if (hits.length >= MAX_SEARCH_RESULTS) return;
          }
        }
      }
    }
  }

  if (opts?.dir) {
    const { store, rel, abs, root } = await resolveInStore(opts.dir, ctx);
    // Fenced at the store's real location: the walk does not follow a link out.
    await walk(abs, path.posix.join(store.id, rel), await realLocation(root));
  } else {
    // Through the branch: a search that cannot see a store cannot report a hit
    // in it, and the store a user is most likely searching is the one they are
    // working on right now. Each store resolves as a read of it does — the same
    // route — so a search reports what a read would show.
    for (const store of await listStores(opts?.branch)) {
      let root: string;
      try {
        ({ root } = await resolveInStore(store.id, ctx));
      } catch (err) {
        // An item whose marketplace this branch does not couple is not on it:
        // its content is base's (003 FR-023) — the one case read from base.
        if (!(err instanceof MarketplaceNotCoupled)) throw err;
        root = store.root;
      }
      await walk(root, store.id, await realLocation(root));
    }
  }
  return hits;
}
