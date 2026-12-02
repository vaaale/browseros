import "server-only";
import path from "node:path";
import { specsRoot } from "@/os/specs-dir";
import { registerBranchScopedNamespace, registerMount, unregisterMount } from "@/os/vfs";
import { SpecFS } from "@/os/fs/spec-fs";
import { ReadonlyFS } from "@/os/fs/readonly-fs";
import { DocsFS } from "@/os/fs/docs-fs";
import { ensureStoresOnce } from "@/lib/specs/seed";
import { listStores, storeMountPath, isProjectStore, SYSTEM_STORE_ID, USER_STORE_ID } from "@/lib/specs/stores";
import { kindOf } from "@/lib/specs/store-kind";
import { selfWorktreesBase } from "@/lib/specs/branch-route";
import { ProjectFS, RetiredMountFS } from "@/lib/specs/project-fs";

/** Anything this module mounts and may sweep at boot. `ProjectFS`'s sweep is a
 *  no-op by construction (a user's working tree is not BOS's to commit), but
 *  the caller should not have to ask which kind it holds. */
type SweepableMount = { runStartupSweep(): Promise<void> };
import { logger } from "@/lib/logging/server-logger";

// Wiring for BOS's system VFS mounts (027-vfs-specfs, extended to fold spec_*/
// docs_* tool-layer special-casing into the VFS itself — agents reach all of
// this through the ordinary file_* tools):
//   /Specs/<store-id>         → SpecFS, one per DISCOVERED directory-scanned
//                               store (remountSpecStores below), writable iff
//                               the store's manifest says so, branch-coupled to
//                               the same `bos/*` feature branch used for BOS's
//                               own source — a genuine customization to BOS core
//                               eventually needs code, so its spec rides the
//                               same branch. `bos-system-specs` is the
//                               READ-ONLY case: every write throws
//                               StoreReadOnlyError regardless of an active
//                               feature branch.
//   /Methods/<id>/templates   → ReadonlyFS(release, pack layers), read-only, one per method
//   /Docs                     → DocsFS(docs/), writable, branch-coupled
//
// Idempotent: the first call registers every mount and kicks each SpecFS's
// one-time crash-recovery sweep. Invoked lazily from vfs.ensureVfs() via
// dynamic import so the low-level VFS never statically depends on the spec layer.

export { USER_STORE_ID };
const COMPONENT = "system-mounts";

export function userSpecRoot(): string {
  return path.join(specsRoot(), USER_STORE_ID);
}
export function systemSpecRoot(): string {
  return path.join(specsRoot(), SYSTEM_STORE_ID);
}

let mounted = false;
/** Every prefix this module currently owns, so a store that goes away can be
 *  UNmounted — an uninstalled thing that stays resolvable reads as still
 *  installed (the same rule the method-template mounts follow). A registered
 *  PROJECT owns two of them: `/Projects/<id>` and the refusing `/Specs/<id>`. */
const specStoreMounts = new Set<string>();

/** Mount every registered method's templates at /Methods/<id>/templates.
 *
 *  045 FR-011. Replaces the single /Templates mount, which could only ever
 *  point at one framework's engine — and pointed it at BOS's own source tree,
 *  so an installed pack had nowhere to put its templates.
 *
 *  Idempotent and re-runnable: install and uninstall both call it, which is
 *  why the one-shot `mounted` latch below does NOT guard it. A latched
 *  remount is the bug this shape exists to avoid — mounts would be correct
 *  only for whatever packs happened to be installed at boot. */
export async function remountMethodTemplates(): Promise<void> {
  const { listMethods } = await import("@/lib/specs/method/registry");
  const { methodTemplateRoots } = await import("@/lib/specs/method/releases");
  const { ensureBuiltinMethod } = await import("@/lib/specs/method/resolve");
  await ensureBuiltinMethod();
  for (const method of listMethods()) {
    // A pack that declares NO templates gets no mount. Mounting anyway pointed
    // /Methods/<id>/templates at the pack root, which is worse than nothing: an
    // agent told to read a template would list the pack's own internals.
    if (!method.templates) continue;
    // `templates` is PACK-RELATIVE: it resolves in the method's content roots —
    // the active release, then the root recorded at registration (091). The
    // layers are resolved per read, so activating or rolling back a release
    // needs no remount, in this module instance or any other.
    const id = method.id;
    registerMount(`/Methods/${id}/templates`, new ReadonlyFS(() => methodTemplateRoots(id)));
  }
}

/** Every directory-scanned spec store currently discovered gets its own SpecFS
 *  at `/Specs/<id>`, and a store that has gone away loses its mount.
 *
 *  This used to be TWO hardcoded mounts — `user-specs` and `bos-system-specs` —
 *  which was true when those were the only stores that existed. 050 made every
 *  registered repository a writable store too, and nothing extended the mount
 *  table, so `/Specs/<repo-id>/…` matched no mount and fell THROUGH to the plain
 *  local VFS. An agent's `file_write "/Specs/fpsoffice/changes/x/proposal.md"`
 *  silently built a decoy tree under `data/vfs/Specs/fpsoffice/`; `file_read`
 *  read its own decoy back and confirmed it; and Build Studio — which reads the
 *  real store through lib/dev/spec-fs.ts — reported `Could not load "…"`. The
 *  write had never reached the store, and nothing on any path said so.
 *
 *  Derived from `listStores()` rather than a list kept here, so a repository
 *  registered at runtime is reachable without a restart and a deregistered one
 *  stops being reachable — the same open/closed rule as the per-pack template
 *  mounts below, and the reason this is NOT guarded by the `mounted` latch.
 *
 *  ITEM-owned stores are deliberately excluded. Their content lives inside the
 *  its marketplace's repo and is already reached by one mechanism — the
 *  `app_spec_*` tools (lib/assistant/tools/server/specs.ts), which refuse
 *  non-item stores for the mirror-image reason. Mounting them here would be a
 *  second path to the same content, which is the failure mode this subsystem
 *  has been burned by most.
 *
 *  Mounting only — the crash-recovery sweep is a BOOT concern and is the
 *  caller's (`ensureSystemMounts`). Firing it from here fired it again on every
 *  register/deregister, where it is both wrong (a store created a moment ago has
 *  nothing to recover) and actively harmful: a background `git commit` racing
 *  the registration's own commands made `registerRepository` fail with "nothing
 *  to commit" when a repository was removed and re-added.
 *
 *  Returns the backends now mounted, so the caller can sweep them. */
export async function remountSpecStores(): Promise<SweepableMount[]> {
  const worktrees = selfWorktreesBase();
  const stores = (await listStores()).filter((s) => s.owner !== "item");

  // A PROJECT contributes TWO prefixes: its real mount at `/Projects/<id>`, and
  // a refusing mount at the `/Specs/<id>` it used to answer on. Both are owned
  // by this module and both must come off when the store goes away — a mount
  // left behind is not inert, it keeps the path resolvable, which reads as
  // "still registered" (the same rule the single-prefix case already follows).
  const wanted = new Set<string>();
  for (const store of stores) {
    wanted.add(storeMountPath(store));
    if (isProjectStore(store)) wanted.add(`/Specs/${store.id}`);
  }

  for (const prefix of [...specStoreMounts]) {
    if (wanted.has(prefix)) continue;
    unregisterMount(prefix);
    specStoreMounts.delete(prefix);
  }

  const mounts: SweepableMount[] = [];
  for (const store of stores) {
    const prefix = storeMountPath(store);
    if (isProjectStore(store)) {
      // Rooted at the REPOSITORY. The project's specs are a directory inside
      // it, addressed at `storeContentPath(store)` — visibly one folder among
      // the source rather than the root of anything, which is the confusion
      // that put an entire game outside any repository.
      const fs = new ProjectFS(store, worktrees);
      registerMount(prefix, fs, { branchScoped: true });
      specStoreMounts.add(prefix);
      mounts.push(fs);

      // REGISTERED, not unregistered (053 FR-004b, D5). Dropping the old mount
      // would let `/Specs/<id>/…` fall through to the plain VFS and write a
      // decoy under `data/vfs/` that reads back perfectly and never reaches the
      // repository. Only a registered backend can refuse, so the refusal IS the
      // mount — and it turns every stale reference, from a prompt or a doc or
      // an old conversation, into a loud error naming the right path.
      const retired = `/Specs/${store.id}`;
      registerMount(retired, new RetiredMountFS(retired, prefix), { branchScoped: true });
      specStoreMounts.add(retired);
      continue;
    }
    // `repoRoot` + `repoOffset`, never `root`: a store reached by symlink has a
    // `root` that is the link, and git must run in the real repo while content
    // resolves one offset below it (lib/specs/stores.ts, `repoOffset`).
    const fs = new SpecFS(store.repoRoot, store.id, worktrees, store.writable, store.repoOffset, { kind: kindOf(store) });
    registerMount(prefix, fs, { branchScoped: true });
    specStoreMounts.add(prefix);
    mounts.push(fs);
  }
  logger().debug(COMPONENT, "spec store mounts registered", { mounts: [...wanted] });
  return mounts;
}

export async function ensureSystemMounts(): Promise<void> {
  if (mounted) return;
  mounted = true;

  await ensureStoresOnce().catch((err) =>
    logger().warn(COMPONENT, "spec store seeding failed", { err: String(err) }),
  );

  // Crash recovery (N-review) runs ONCE, at boot, over the stores mounted then —
  // see remountSpecStores for why it does not belong inside it.
  // Awaited: a sweep left running after this returns runs git in a store
  // beside whatever the caller does next. Through the process helper a sweep
  // is a few ms of git per tree, and the stores sweep in parallel.
  await Promise.all((await remountSpecStores()).map((fs) => fs.runStartupSweep()));

  // Per-pack template mounts (FR-011).
  await remountMethodTemplates();

  // 046 FR-017 retired the /Templates alias. 045 kept it pointing at
  // `.specify/templates` for one release; 046 DELETED that directory, so the
  // alias now resolves to nothing — keeping it would mean every prompt reading
  // /Templates/commands/<step>.md fails at runtime with an empty read rather
  // than a missing mount, which is the harder failure to attribute. Every
  // reference was rewritten to /Methods/<id>/templates in the same change.
  // Branch-scoped (057 FR-015): DocsFS reads the active branch's docs.
  registerMount("/Docs", new DocsFS(), { branchScoped: true });
  // The store namespaces themselves, whatever is mounted in them now: a spec
  // store or a project answers per feature branch, and a path there with no
  // store under it is a decoy no store reads.
  registerBranchScopedNamespace("/Specs");
  registerBranchScopedNamespace("/Projects");

  logger().debug(COMPONENT, "system VFS mounts registered", {
    userSpecRoot: userSpecRoot(),
    systemSpecRoot: systemSpecRoot(),
  });
}
