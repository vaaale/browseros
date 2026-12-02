import "server-only";
import path from "node:path";
import { LocalFS } from "./local-fs";
import { listWorktrees, hasUncommitted, workingDiff } from "./git-fs";
import { ensureRepo } from "@/lib/gitfs/store";
import { commitOnSave } from "@/lib/specs/store-git";
import { STORE_MANIFEST, PROJECT_MANIFEST } from "@/lib/specs/stores";
import type { StoreKind } from "@/lib/specs/store-kind";
import { boundDiff, deterministicMessage } from "./commit-message";
import { orAbsent, pathExists } from "@/os/path-exists";
import { getActiveBranch } from "@/lib/specs/feature-context";
import {
  branchReadRoot,
  prepareStoreWrite,
  selfWorktreePath,
  type RoutedStore,
  type WriteTarget,
} from "@/lib/specs/branch-route";
import { logger } from "@/lib/logging/server-logger";
import type { FSBackend } from "../fs-types";
import type { VfsEntry } from "../types";

// SpecFS (027-vfs-specfs): the FSBackend mounted at /Specs/<store-id> (one
// instance per spec store — user-specs and bos-system-specs).
//
// Root resolution: the 020 branch-coupled Feature Context (getActiveBranch) —
// the SAME feature branch used for BOS's own source code — routed by
// src/lib/specs/branch-route.ts, the ONE route Build Studio's door
// (src/lib/dev/spec-fs.ts) takes too. Which branch copy a read or write
// resolves to, the write gate (read-only store, branch required, a feature
// branch), the Project rule and the frozen sections are all stated there; this
// class adds what is the VFS's own: the LocalFS over the resolved root, the
// debounced commit, the crash-recovery sweep and the listing filter.
//
// This is FRAGILE orchestration (git worktrees + a Supervisor that may hold the
// same branch), so the routing logs at DEBUG.

const COMPONENT = "specfs";
const DEBOUNCE_MS = 2_000;

/** Optional DI seam for an LLM-generated commit message (027 spec). When unset,
 *  a deterministic message is used. Kept as a hook so wiring the model client is
 *  an isolated, non-blocking change and a model outage always degrades to the
 *  deterministic fallback. */
export type CommitMessageFn = (diff: string) => Promise<string>;

interface PendingCommit {
  timer: ReturnType<typeof setTimeout>;
  root: string;
}

export class SpecFS implements FSBackend {
  private readonly pending = new Map<string, PendingCommit>();
  private commitMessageFn: CommitMessageFn | null = null;
  private sweep: Promise<void> | undefined;

  constructor(
    /** The store's GIT REPO root — every git command runs here. NOT necessarily
     *  the content root: see `repoOffset`. */
    private readonly repoRoot: string,
    /** Store id, used for the Supervisor worktree mount path (…/specs/<id>). */
    private readonly storeId: string,
    /** Base dir for self-provisioned worktrees (data/specs/.worktrees). */
    private readonly worktreesBase: string,
    /** Whether this store can be written to at all. `false` for
     *  bos-system-specs — every write throws StoreReadOnlyError regardless
     *  of any active feature branch. */
    private readonly writable: boolean,
    /** The store's CONTENT root within its repo — `""` when the store IS its
     *  repo (user-specs, bos-system-specs), `"openspec"`/`"specs"` for a
     *  registered repository, which keeps its specs where the framework's own
     *  CLI expects them (050 FR-003).
     *
     *  Taken verbatim from `SpecStore.repoOffset`, recorded at discovery —
     *  never derived from `root`/`repoRoot`, which is wrong for any store
     *  reached by symlink (see lib/specs/stores.ts). Content resolves at
     *  `<git root>/<repoOffset>`; git keeps running at `<git root>`, because
     *  a commit is a whole-repo operation and the store may legitimately be one
     *  folder of a project the user also writes code in. */
    private readonly repoOffset = "",
    /** Store POLICY that is not gate policy.
     *
     *  Everything else in this class — the writable gate, the active-branch
     *  requirement, atomic write, `commitOnSave`, the self-worktree hand-off —
     *  is one implementation shared by every store, and must stay that way: a
     *  second copy of the branch gate is a security hole, not a quirk
     *  (AGENTS.md §1.3 L). These two are different. They encode what a SPEC
     *  STORE is, and applying them to a repository root is actively wrong:
     *
     *  - `hideDotfiles` keeps a store listing free of `.git`; at a repository
     *    root it hides `.gitignore`, `.github/` and `.eslintrc`, which are
     *    source.
     *  - `startupSweep` commits whatever it finds uncommitted. It is kept off a
     *    user's own code today ONLY because a project's spec folder is a
     *    subdirectory, so `repoOffset` scopes it. Mount the repository root and
     *    that protection disappears while the sweep remains — BOS would commit
     *    a user's unstaged edits under a chore message, in a repository it
     *    merely contributes to (050 FR-003b).
     */
    private readonly policy: {
      hideDotfiles?: boolean;
      startupSweep?: boolean;
      /** What this store IS (store-kind.ts) — which branches couple it, and
       *  whether its root holds only Projects. Default `user-specs`: what an
       *  undeclared directory-scanned store is (`kindOf`). A registered
       *  project mounted at its repository root is `arbitrary`, which is also
       *  what routes its `prj/*` branch to the project's workspace. */
      kind?: StoreKind;
    } = {},
  ) {}

  /** This store, as the shared route sees it. */
  private get routed(): RoutedStore {
    return {
      id: this.storeId,
      repoRoot: this.repoRoot,
      repoOffset: this.repoOffset,
      writable: this.writable,
      kind: this.policy.kind ?? "user-specs",
    };
  }

  /** True when this store's content is a SUBDIRECTORY of its repo, so every git
   *  operation must be pathspec-scoped to it. */
  private get scoped(): boolean {
    return this.repoOffset !== "";
  }

  /** The CONTENT root inside a given git root (base checkout or worktree). */
  private contentRoot(gitRoot: string): string {
    return this.repoOffset ? path.join(gitRoot, this.repoOffset) : gitRoot;
  }

  setCommitMessageFn(fn: CommitMessageFn | null): void {
    this.commitMessageFn = fn;
  }

  // ---- root resolution -----------------------------------------------------

  /** Where a READ resolves: the shared route's answer for the active branch
   *  (branch-route.ts `branchReadRoot`), else the base checkout. A branch
   *  whose copy should be there and is not FAILS the read — it is never
   *  answered with base (038 FR-015).
   *
   *  Returns the CONTENT root — reads go through LocalFS, never through git. */
  private async readRoot(): Promise<string> {
    const gitRoot = await branchReadRoot(this.routed, await getActiveBranch(), { worktreesBase: this.worktreesBase });
    return this.contentRoot(gitRoot ?? this.repoRoot);
  }

  /** The shared write preparation (branch-route.ts `prepareStoreWrite`): the
   *  gate, the branch copy, the Project rule, the frozen sections. A
   *  self-provisioned worktree handed over to the Supervisor is flushed through
   *  THIS instance, so its debounce timer goes with it. */
  private async requireWriteBackend(...targets: WriteTarget[]): Promise<{ backend: LocalFS; commitKey: string; root: string }> {
    const branch = await getActiveBranch();
    const { gitRoot } = await prepareStoreWrite(this.routed, branch, targets, {
      worktreesBase: this.worktreesBase,
      flushSelf: (self) => this.flushDir(`branch:${branch}`, self),
    });
    // `root` is the GIT root — it is what gets committed, and a commit is a
    // whole-repo operation. Content is written one `repoOffset` below it.
    return { backend: new LocalFS(this.contentRoot(gitRoot)), commitKey: `branch:${branch}`, root: gitRoot };
  }

  private async readBackend(): Promise<LocalFS> {
    await this.maybeStartupSweep();
    return new LocalFS(await this.readRoot());
  }

  // ---- commit scheduling ---------------------------------------------------

  private schedule(commitKey: string, root: string): void {
    const existing = this.pending.get(commitKey);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      void this.flushDir(commitKey, root).catch((err) =>
        logger().error(COMPONENT, "debounced commit failed", err, { commitKey, root }),
      );
    }, DEBOUNCE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.pending.set(commitKey, { timer, root });
  }

  /** `gitRoot` is a repo root or worktree dir; the commit is taken over this
   *  store's CONTENT root inside it. For a store that IS its repo the two are
   *  the same and this is exactly the previous behaviour; for a store rooted in
   *  a repo SUBDIRECTORY, `commitOnSave` pathspec-scopes it so a spec save never
   *  sweeps in the user's unrelated source changes elsewhere in their project.
   *  That routing is `commitOnSave`'s — the ONE spec-save commit policy, already
   *  used by lib/dev/spec-fs.ts — not a second copy of it here. */
  private async flushDir(commitKey: string, gitRoot: string): Promise<void> {
    const p = this.pending.get(commitKey);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(commitKey);
    }
    const content = this.contentRoot(gitRoot);
    if (!(await hasUncommitted(content, this.scoped))) return;
    const message = await this.buildCommitMessage(content);
    await commitOnSave(content, message);
  }

  /** Force any pending writes for `branch` to commit now. Precondition for any
   *  read of the branch's COMMITTED state (e.g. promote) — branch-keyed,
   *  matching the 020 promote flow this exists for. */
  async flushPending(branch: string): Promise<void> {
    const commitKey = `branch:${branch}`;
    const p = this.pending.get(commitKey);
    const root = p?.root ?? selfWorktreePath(this.worktreesBase, branch);
    if (!(await pathExists(root))) return;
    await this.flushDir(commitKey, root);
  }

  private async buildCommitMessage(root: string): Promise<string> {
    // workingDiff contains its own failures: the message falls back below.
    const diff = await workingDiff(root, this.scoped);
    const bounded = boundDiff(diff);
    if (this.commitMessageFn) {
      try {
        const msg = (await this.commitMessageFn(bounded)).trim();
        if (msg) return msg.slice(0, 200);
      } catch (err) {
        logger().debug(COMPONENT, "LLM commit message failed; using fallback", { err: String(err) });
      }
    }
    return deterministicMessage(bounded);
  }

  /** Crash recovery (N-review): sweep uncommitted worktree state into a recovery
   *  commit so a crash inside the debounce window never silently loses edits.
   *
   *  The one sweep, shared: every caller awaits the same run. A flag set as the
   *  sweep STARTED let a read or write arriving meanwhile skip it and run its
   *  git beside the sweep's commit in the same repository. */
  private maybeStartupSweep(): Promise<void> {
    this.sweep ??= this.startupSweep();
    return this.sweep;
  }

  private async startupSweep(): Promise<void> {
    // A store that opts out has nothing BOS may commit on the user's behalf.
    if (this.policy.startupSweep === false) return;
    try {
      await ensureRepo(this.repoRoot);
      const roots = [this.repoRoot, ...(await listWorktrees(this.repoRoot))];
      for (const gitRoot of roots) {
        // Scoped to this store's content, same as flushDir — a registered
        // repository's repo root is the USER'S PROJECT, and "recovering" their
        // uncommitted source into a BOS chore commit is not this sweep's to do.
        const root = this.contentRoot(gitRoot);
        if (!(await pathExists(root))) continue;
        if (await hasUncommitted(root, this.scoped)) {
          logger().debug(COMPONENT, "startup sweep: committing recovered edits", { root });
          await commitOnSave(root, "chore: recover uncommitted spec edits (startup sweep)");
        }
      }
    } catch (err) {
      // Contained: the edits stay on disk for the next sweep, and the store
      // stays readable — every read awaits this sweep. Logged with its cause.
      logger().warn(COMPONENT, "startup sweep failed", { storeId: this.storeId, err: String(err) });
    }
  }

  // ---- FSBackend: reads ----------------------------------------------------

  async list(relPath: string): Promise<VfsEntry[]> {
    // A folder that does not exist (yet) lists empty; any other failure is one.
    const entries = (await orAbsent((await this.readBackend()).list(relPath))) ?? [];
    // Hide git internals and the store/Project manifests from the file view
    // (matches the pre-027 spec listing behaviour, extended for Projects).
    // A PROJECT opts out: its dot-prefixed files are source.
    if (this.policy.hideDotfiles === false) return entries;
    return entries.filter((e) => !e.name.startsWith(".") && e.name !== STORE_MANIFEST && e.name !== PROJECT_MANIFEST);
  }
  async stat(relPath: string): Promise<VfsEntry> {
    return (await this.readBackend()).stat(relPath);
  }
  async readText(relPath: string): Promise<string> {
    return (await this.readBackend()).readText(relPath);
  }
  async readBuffer(relPath: string): Promise<Buffer> {
    return (await this.readBackend()).readBuffer(relPath);
  }
  async exists(relPath: string): Promise<boolean> {
    return (await this.readBackend()).exists(relPath);
  }

  // ---- FSBackend: writes (through the shared gate and route) ----------------

  async writeText(relPath: string, content: string): Promise<void> {
    const { backend, commitKey, root } = await this.requireWriteBackend({ rel: relPath, kind: "file" });
    await backend.writeText(relPath, content);
    this.schedule(commitKey, root);
  }
  async writeBuffer(relPath: string, data: Buffer): Promise<void> {
    const { backend, commitKey, root } = await this.requireWriteBackend({ rel: relPath, kind: "file" });
    await backend.writeBuffer(relPath, data);
    this.schedule(commitKey, root);
  }
  async mkdir(relPath: string): Promise<void> {
    const { backend } = await this.requireWriteBackend({ rel: relPath, kind: "dir" });
    await backend.mkdir(relPath);
  }
  async remove(relPath: string): Promise<void> {
    const { backend, commitKey, root } = await this.requireWriteBackend({ rel: relPath, kind: "existing" });
    await backend.remove(relPath);
    this.schedule(commitKey, root);
  }
  async rename(fromRel: string, toRel: string): Promise<void> {
    const { backend, commitKey, root } = await this.requireWriteBackend({ rel: fromRel, kind: "existing" }, { rel: toRel, kind: "like-source" });
    await backend.rename(fromRel, toRel);
    this.schedule(commitKey, root);
  }

  // ---- lifecycle hooks used by the mount initializer -----------------------

  /** Public entry to the one-time crash-recovery sweep (run at mount time). */
  async runStartupSweep(): Promise<void> {
    await this.maybeStartupSweep();
  }
}
