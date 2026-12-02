// Unit tests for SpecFS (src/os/fs/spec-fs.ts), the FSBackend mounted at
// /Specs/<store-id>. tests/specs/branch-mount-split-brain.test.ts already
// covers the Supervisor/self-worktree split-brain hand-off in depth; this
// file covers what that one doesn't: the read side entirely (list/stat/
// readText/readBuffer/exists, manifest filtering, every root-resolution
// branch), the standalone-dev (no Supervisor) write path, the two error
// classes (the shared gate's — src/lib/specs/branch-route.ts), the
// commit-message DI hook, flushPending(), and the startup
// crash-recovery sweep.
//   npm run test:unit -- tests/specs/spec-fs-core.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import { join } from "path";
import { tmpdir } from "os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { SpecFS } from "../../src/os/fs/spec-fs";
import { BranchRequiredError, StoreReadOnlyError } from "../../src/lib/specs/branch-route";
import { withFeatureScope } from "../../src/lib/specs/feature-context";
import { ensureRepo } from "../../src/lib/gitfs/store";
import { ensureWorktree } from "../../src/os/fs/git-fs";
import { STORE_MANIFEST, PROJECT_MANIFEST } from "../../src/lib/specs/stores";
import { encodeBranchDir } from "../../src/lib/specs/feature-id";

// Real git repos MUST live outside browseros' own working tree — see
// tests/specs/git-fs.test.ts for why (git walks up to the enclosing .git).
function scratchDir(label: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `${label}-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sysGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** Stub global.fetch so supervisorEnabled()/supervisorBeginOrThrow() believe a
 *  Supervisor is running, without a real Supervisor process. Mirrors
 *  tests/specs/branch-mount-split-brain.test.ts. */
function stubSupervisor(worktree: string, opts?: { fail?: boolean }): () => void {
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  __resetBeginMemoForTest();
  const realFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/__supervisor/begin")) {
      if (opts?.fail) return new Response(JSON.stringify({ ok: false, error: "begin failed (test)" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, branch: "x", worktree }), { status: 200 });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return () => {
    delete process.env.BOS_SUPERVISOR_URL;
    global.fetch = realFetch;
    __resetBeginMemoForTest();
  };
}

// ---- Error classes ----

test("writes to a non-writable store always throw StoreReadOnlyError, branch or not", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-readonly");
  try {
    const fs = new SpecFS(join(dir, "repo"), "bos-system-specs", join(dir, ".worktrees"), false);
    await expect(fs.writeText("a.md", "x")).rejects.toThrow(StoreReadOnlyError);
    await expect(
      withFeatureScope({ branch: "bos/testfixture-x" }, () => fs.writeText("a.md", "x")),
    ).rejects.toThrow(StoreReadOnlyError);
  } finally {
    cleanup();
  }
});

test("writes to a writable store with no active feature context throw BranchRequiredError", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-no-context");
  try {
    const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
    await expect(fs.writeText("a.md", "x")).rejects.toThrow(BranchRequiredError);
  } finally {
    cleanup();
  }
});

// ---- Standalone dev (no Supervisor): self-provisioned worktree read/write ----

test("standalone dev: writes self-provision a worktree, reads see them, flushPending commits", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-standalone");
  try {
    const repoRoot = join(dir, "repo");
    const worktreesBase = join(dir, ".worktrees");
    const fs = new SpecFS(repoRoot, "user-specs", worktreesBase, true);

    await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
      // Inside a Project: a loose file at the store root is refused
      // (tests/specs/spec-doors-contract.test.ts).
      await fs.writeText("proj/page.md", "content");
      await fs.mkdir("proj/sub");
      await fs.writeBuffer("proj/blob.bin", Buffer.from([1, 2, 3]));
      // Manifests and dotfiles are hidden from the listing.
      await fs.writeText(STORE_MANIFEST, "{}");
      await fs.writeText(`proj/${PROJECT_MANIFEST}`, "{}");

      expect((await fs.list("")).map((e) => e.name)).toEqual(["proj"]);
      const names = (await fs.list("proj")).map((e) => e.name).sort();
      expect(names).toEqual(["blob.bin", "page.md", "sub"]);

      expect(await fs.exists("proj/page.md")).toBe(true);
      expect(await fs.readText("proj/page.md")).toBe("content");
      expect(await fs.readBuffer("proj/blob.bin")).toEqual(Buffer.from([1, 2, 3]));
      expect((await fs.stat("proj/page.md")).type).toBe("file");

      await fs.rename("proj/page.md", "proj/renamed.md");
      expect(await fs.exists("proj/page.md")).toBe(false);
      expect(await fs.exists("proj/renamed.md")).toBe(true);

      await fs.remove("proj/renamed.md");
      expect(await fs.exists("proj/renamed.md")).toBe(false);

      await fs.flushPending("bos/testfixture-feature");
    });

    const worktreePath = join(worktreesBase, "bos__testfixture-feature");
    expect(sysGit(worktreePath, ["log", "-1", "--format=%s"])).toBeTruthy();
    expect(sysGit(worktreePath, ["status", "--porcelain"])).toBe("");
  } finally {
    cleanup();
  }
});

test("flushPending() is a no-op when the branch was never written", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-flush-noop");
  try {
    const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
    await expect(fs.flushPending("bos/testfixture-never-touched")).resolves.toBeUndefined();
  } finally {
    cleanup();
  }
});

// ---- readRoot()'s fallback ladder without a Supervisor ----

test("readRoot(): no active branch reads the base checkout directly", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-read-no-branch");
  try {
    const repoRoot = join(dir, "repo");
    await ensureRepo(repoRoot);
    writeFileSync(join(repoRoot, "base.md"), "base content");
    sysGit(repoRoot, ["add", "-A"]);
    sysGit(repoRoot, ["commit", "--quiet", "-m", "seed"]);

    const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
    expect(await fs.readText("base.md")).toBe("base content");
  } finally {
    cleanup();
  }
});

test("readRoot(): an active branch that was never materialized falls back to the base checkout", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-read-unmaterialized");
  try {
    const repoRoot = join(dir, "repo");
    await ensureRepo(repoRoot);
    writeFileSync(join(repoRoot, "base.md"), "base content");
    sysGit(repoRoot, ["add", "-A"]);
    sysGit(repoRoot, ["commit", "--quiet", "-m", "seed"]);

    const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
    await withFeatureScope({ branch: "bos/testfixture-never-written" }, async () => {
      expect(await fs.readText("base.md")).toBe("base content");
    });
  } finally {
    cleanup();
  }
});

// ---- Supervisor-stubbed reads/writes ----

test("readRoot(): resolves through the Supervisor's mounted worktree when one exists", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-read-supervisor");
  try {
    const worktree = join(dir, "fake-worktree");
    mkdirSync(join(worktree, "specs", "user-specs"), { recursive: true });
    writeFileSync(join(worktree, "specs", "user-specs", "branch-only.md"), "branch content");
    const restore = stubSupervisor(worktree);
    try {
      const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
      await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
        expect(await fs.readText("branch-only.md")).toBe("branch content");
      });
    } finally {
      restore();
    }
  } finally {
    cleanup();
  }
});

// It used to answer with BASE here — the branch's content silently replaced by
// the default branch's, while Build Studio's door threw for the same read (038
// FR-015: reads go through the same branch as writes;
// tests/specs/spec-doors-contract.test.ts).
test("readRoot(): a read fails, naming the branch and the cause, when the Supervisor's begin call fails", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-read-supervisor-fail");
  try {
    const repoRoot = join(dir, "repo");
    await ensureRepo(repoRoot);
    writeFileSync(join(repoRoot, "base.md"), "base content");
    sysGit(repoRoot, ["add", "-A"]);
    sysGit(repoRoot, ["commit", "--quiet", "-m", "seed"]);

    const restore = stubSupervisor("/unused", { fail: true });
    try {
      const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
      await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
        await expect(fs.readText("base.md")).rejects.toThrow(/not mounted on branch "bos\/testfixture-feature": begin failed \(test\)/);
      });
    } finally {
      restore();
    }
  } finally {
    cleanup();
  }
});

test("writeRoot(): under the Supervisor, writes land in its mounted worktree", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-write-supervisor");
  try {
    const worktree = join(dir, "fake-worktree");
    mkdirSync(join(worktree, "specs", "user-specs"), { recursive: true });
    const restore = stubSupervisor(worktree);
    try {
      const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
      await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
        await fs.writeText("proj/page.md", "content");
      });
      const written = join(worktree, "specs", "user-specs", "proj", "page.md");
      expect(existsSync(written)).toBe(true);
      expect(readFileSync(written, "utf8")).toBe("content");
    } finally {
      restore();
    }
  } finally {
    cleanup();
  }
});

test("hand-off: a self worktree whose edits could not be committed is kept, and the write fails with why", async () => {
  // handOffSelfWorktree logged a failed flush and went on to
  // `git worktree remove --force` — deleting exactly the edits the flush had
  // failed to commit.
  const { dir, cleanup } = scratchDir("spec-fs-handoff-flush-fails");
  try {
    const repoRoot = join(dir, "repo");
    await ensureRepo(repoRoot);
    const branch = "bos/testfixture-handoff";
    const self = join(dir, ".worktrees", encodeBranchDir(branch));
    await ensureWorktree(repoRoot, self, branch);
    writeFileSync(join(self, "unsaved.md"), "a crash's edit\n");
    // The flush's `git add` cannot take the worktree's index.
    const adminDir = sysGit(self, ["rev-parse", "--absolute-git-dir"]);
    writeFileSync(join(adminDir, "index.lock"), "");
    const worktree = join(dir, "fake-worktree");
    mkdirSync(join(worktree, "specs", "user-specs"), { recursive: true });
    const restore = stubSupervisor(worktree);
    try {
      const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
      await withFeatureScope({ branch }, async () => {
        await expect(fs.writeText("proj/page.md", "content")).rejects.toThrow(/index\.lock/);
      });
      expect(readFileSync(join(self, "unsaved.md"), "utf8"), "the uncommitted edit survives").toBe("a crash's edit\n");
    } finally {
      restore();
    }
  } finally {
    cleanup();
  }
});

test("writeRoot(): under the Supervisor, throws with the mount-error cause when the store isn't mounted yet", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-write-not-mounted");
  try {
    // No specs/user-specs dir under the fake worktree — SpecFS.dirExists fails.
    const worktree = join(dir, "fake-worktree");
    mkdirSync(worktree, { recursive: true });
    const restore = stubSupervisor(worktree);
    try {
      const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
      await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
        await expect(fs.writeText("proj/page.md", "content")).rejects.toThrow(/not mounted on branch/);
      });
    } finally {
      restore();
    }
  } finally {
    cleanup();
  }
});

// ---- Commit-message DI hook (setCommitMessageFn / buildCommitMessage) ----

test("setCommitMessageFn(): a successful custom message is used verbatim (trimmed)", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-commit-msg-custom");
  try {
    const fs = new SpecFS(join(dir, "repo"), "user-specs", join(dir, ".worktrees"), true);
    fs.setCommitMessageFn(async () => "  custom message  ");
    await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
      await fs.writeText("proj/page.md", "content");
      await fs.flushPending("bos/testfixture-feature");
    });
    const worktreePath = join(dir, ".worktrees", "bos__testfixture-feature");
    expect(sysGit(worktreePath, ["log", "-1", "--format=%s"])).toBe("custom message");
  } finally {
    cleanup();
  }
});

test("setCommitMessageFn(): an empty or throwing custom message falls back to the deterministic one", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-commit-msg-fallback");
  try {
    const fsEmpty = new SpecFS(join(dir, "repo-empty"), "user-specs", join(dir, ".worktrees-empty"), true);
    fsEmpty.setCommitMessageFn(async () => "   ");
    await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
      await fsEmpty.writeText("proj/page.md", "content");
      await fsEmpty.flushPending("bos/testfixture-feature");
    });
    const emptyMsg = sysGit(join(dir, ".worktrees-empty", "bos__testfixture-feature"), ["log", "-1", "--format=%s"]);
    expect(emptyMsg).not.toBe("");
    expect(emptyMsg).not.toBe("   ");

    const fsThrow = new SpecFS(join(dir, "repo-throw"), "user-specs", join(dir, ".worktrees-throw"), true);
    fsThrow.setCommitMessageFn(async () => {
      throw new Error("model unavailable");
    });
    await withFeatureScope({ branch: "bos/testfixture-feature" }, async () => {
      await fsThrow.writeText("proj/page.md", "content");
      await fsThrow.flushPending("bos/testfixture-feature");
    });
    const throwMsg = sysGit(join(dir, ".worktrees-throw", "bos__testfixture-feature"), ["log", "-1", "--format=%s"]);
    expect(throwMsg).toBeTruthy();
  } finally {
    cleanup();
  }
});

// ---- Startup crash-recovery sweep ----

test("runStartupSweep(): no-ops when nothing is uncommitted, and only runs once", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-sweep-noop");
  try {
    const repoRoot = join(dir, "repo");
    const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
    await fs.runStartupSweep();
    await fs.runStartupSweep(); // second call shares the first run: a true no-op
    expect(sysGit(repoRoot, ["log", "-1", "--format=%s"])).toBe("init content repo");
  } finally {
    cleanup();
  }
});

test("runStartupSweep(): recovers uncommitted edits left on the base checkout and any worktree", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-sweep-recover");
  try {
    const repoRoot = join(dir, "repo");
    await ensureRepo(repoRoot);
    // Simulate a crash before the debounced commit: an uncommitted edit
    // sitting directly on disk, never routed through SpecFS.writeText.
    writeFileSync(join(repoRoot, "uncommitted.md"), "orphaned edit");

    const worktreePath = join(dir, "wt");
    await ensureWorktree(repoRoot, worktreePath, "bos/testfixture-orphan");
    writeFileSync(join(worktreePath, "also-orphaned.md"), "orphaned edit 2");

    const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
    await fs.runStartupSweep();

    expect(sysGit(repoRoot, ["status", "--porcelain"])).toBe("");
    expect(sysGit(repoRoot, ["log", "-1", "--format=%s"])).toContain("recover uncommitted spec edits");
    expect(sysGit(worktreePath, ["status", "--porcelain"])).toBe("");
    expect(sysGit(worktreePath, ["log", "-1", "--format=%s"])).toContain("recover uncommitted spec edits");
  } finally {
    cleanup();
  }
});

test("runStartupSweep(): contains a failure (e.g. an unusable repo root): logged, not thrown, so the store stays readable", async () => {
  const { dir, cleanup } = scratchDir("spec-fs-sweep-failure");
  try {
    // A plain FILE where SpecFS expects to mkdir a repo directory — ensureRepo's
    // `fs.mkdir(root, {recursive:true})` must fail with ENOTDIR.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const repoRoot = join(blocker, "repo");

    const fs = new SpecFS(repoRoot, "user-specs", join(dir, ".worktrees"), true);
    await expect(fs.runStartupSweep()).resolves.toBeUndefined();
  } finally {
    cleanup();
  }
});
