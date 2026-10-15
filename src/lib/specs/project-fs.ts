import "server-only";
import path from "node:path";
import { SpecFS } from "@/os/fs/spec-fs";
import type { FSBackend } from "@/os/fs-types";
import type { VfsEntry } from "@/os/types";
import type { SpecStore } from "./stores";

// 053 — the VFS surface of a registered PROJECT.
//
// `/Projects/<id>` is rooted at the project's REPOSITORY, not at the spec
// folder inside it. That distinction is the whole of the observed failure: the
// repository was visible to BOS only as its spec subdirectory, so an
// orchestrator asked to build a game guessed that `/Specs/fpsoffice/` was the
// repository root (it is `<repo>/openspec`), and wrote the entire project into
// the VFS instead, outside any repository.

/**
 * Thrown by a mount that exists ONLY to refuse.
 *
 * Carries the replacement path, because the agent or user who reached the old
 * one needs the new one in the same breath — a bare "not found" sends them
 * looking for the content rather than for the correct path.
 */
export class RetiredMountError extends Error {
  constructor(
    readonly retiredPrefix: string,
    readonly replacement: string,
  ) {
    super(
      `"${retiredPrefix}" is retired and is no longer where this content lives. ` +
        `Use "${replacement}" instead — it is rooted at the repository itself, with the project's ` +
        `specifications as one directory inside it.`,
    );
    this.name = "RetiredMountError";
  }
}

/**
 * A backend whose every method refuses.
 *
 * REGISTERED, NEVER UNREGISTERED, and that is the entire point.
 * `unregisterMount` does not fail closed: `findMount` returns null and the path
 * falls through to the plain VFS, which creates a real directory under
 * `data/vfs/`. A write there succeeds, reads back perfectly, and never reaches
 * the repository — 050 FR-003c's decoy, found only because Build Studio (which
 * reads the real store) reported the file missing while the agent's own
 * `file_read` confirmed it was there.
 *
 * So retiring a path by removing its mount is worse than leaving it. Only a
 * registered backend can refuse, and the refusal is what turns every missed
 * call site in the `/Specs` → `/Projects` cutover from silent data loss into a
 * loud, actionable error.
 */
export class RetiredMountFS implements FSBackend {
  constructor(
    private readonly retiredPrefix: string,
    private readonly replacement: string,
  ) {}

  private refuse(): never {
    throw new RetiredMountError(this.retiredPrefix, this.replacement);
  }

  async list(): Promise<VfsEntry[]> {
    this.refuse();
  }
  async stat(): Promise<VfsEntry> {
    this.refuse();
  }
  async readText(): Promise<string> {
    this.refuse();
  }
  async readBuffer(): Promise<Buffer> {
    this.refuse();
  }
  /** `exists` answers FALSE rather than throwing: it is a question, and "no" is
   *  a true and useful answer that keeps callers which probe before reading
   *  (rather than reading and handling the error) from breaking. Every path
   *  that would then WRITE still refuses loudly. */
  async exists(): Promise<boolean> {
    return false;
  }
  async writeText(): Promise<void> {
    this.refuse();
  }
  async writeBuffer(): Promise<void> {
    this.refuse();
  }
  async mkdir(): Promise<void> {
    this.refuse();
  }
  async remove(): Promise<void> {
    this.refuse();
  }
  async rename(): Promise<void> {
    this.refuse();
  }
}

/**
 * The filesystem behind `/Projects/<id>`.
 *
 * COMPOSES `SpecFS` rather than reimplementing or merely reconfiguring it.
 *
 * Not a reimplementation, because the branch gate, the writable gate, the
 * commit-on-save scheduling and the worktree hand-off are one policy that must
 * have one implementation — a divergence between two copies of that routing is
 * called a security hole in this repo's own rules, and it has happened before
 * between the two spec-fs files.
 *
 * Not plain `new SpecFS(..., repoOffset: "")` either, which was the first
 * draft's answer. An empty offset is not a neutral configuration: it is what
 * switches off the startup sweep's scoping while leaving the sweep, and it
 * leaves the dot-prefixed filter in place over a code tree. Both of those are
 * STORE policy rather than gate policy, so they are expressed as options on
 * SpecFS and set here — one gate, two different stores.
 */
export class ProjectFS implements FSBackend {
  private readonly inner: SpecFS;

  constructor(store: SpecStore, worktreesBase: string) {
    this.inner = new SpecFS(
      store.repoRoot,
      store.id,
      worktreesBase,
      store.writable,
      // The mount IS the repository root, so there is no offset to descend. The
      // project's specs are addressed as a path BELOW this mount, like any
      // other directory in the repository — which is the point: one path, and
      // the specs are visibly one folder among the source rather than the root
      // of anything.
      "",
      {
        hideDotfiles: false,
        startupSweep: false,
        // A project's branch resolves to its WORKSPACE — a worktree of this
        // repository — not to `<codeWorktree>/specs/<id>`, which is a BrowserOS
        // preview's coupled-mount layout and does not exist for a `prj/*`
        // branch (the preview routes refuse one by design).
        branchRoot: async (branch) => {
          const { supervisorWorkspaceBeginOrThrow } = await import("@/lib/devharness/supervisor");
          const { worktree } = await supervisorWorkspaceBeginOrThrow(branch, store.id);
          return { gitRoot: worktree };
        },
      },
    );
  }

  list(relPath: string): Promise<VfsEntry[]> {
    return this.inner.list(relPath);
  }
  stat(relPath: string): Promise<VfsEntry> {
    return this.inner.stat(relPath);
  }
  readText(relPath: string): Promise<string> {
    return this.inner.readText(relPath);
  }
  readBuffer(relPath: string): Promise<Buffer> {
    return this.inner.readBuffer(relPath);
  }
  exists(relPath: string): Promise<boolean> {
    return this.inner.exists(relPath);
  }
  writeText(relPath: string, content: string): Promise<void> {
    return this.inner.writeText(relPath, content);
  }
  writeBuffer(relPath: string, data: Buffer): Promise<void> {
    return this.inner.writeBuffer(relPath, data);
  }
  mkdir(relPath: string): Promise<void> {
    return this.inner.mkdir(relPath);
  }
  remove(relPath: string): Promise<void> {
    return this.inner.remove(relPath);
  }
  rename(fromRel: string, toRel: string): Promise<void> {
    return this.inner.rename(fromRel, toRel);
  }

  /** A no-op by construction — see the `startupSweep` policy above. Kept so a
   *  caller can sweep every mount uniformly without asking what kind it is. */
  async runStartupSweep(): Promise<void> {
    await this.inner.runStartupSweep();
  }

  /** Flush pending writes for a branch, as SpecFS does — the precondition for
   *  reading a branch's COMMITTED state. */
  async flushPending(branch: string): Promise<void> {
    await this.inner.flushPending(branch);
  }
}

/** Where a project's workspace worktree lives for `branch`, mirroring the
 *  Supervisor's own `workspacePath`. Exported so a consumer that needs the host
 *  path (not a VFS path) has one answer rather than composing it. */
export function projectWorkspacePath(worktreesBase: string, repoId: string, branch: string): string {
  return path.join(worktreesBase, "projects", repoId, branch.replace(/^prj\//, ""));
}
