/**
 * Reproduction (008-files-multiselect-dragdrop, FR-010):
 *
 *   `vfs.move()` promises in its own doc comment that "a move never clobbers
 *   an existing item". The UNMOUNTED branch keeps that promise — it picks a
 *   non-colliding sibling through `uniqueSiblingInDir()` before renaming. The
 *   MOUNTED branch did not:
 *
 *       const rel = path.posix.join(mDest.rel, path.posix.basename(fromNorm));
 *       await mFrom.backend.rename(mFrom.rel, rel);
 *
 *   `rename(2)` (and every backend built on it) silently replaces the
 *   destination, so dragging `notes.txt` into a mounted folder that already
 *   held a `notes.txt` DESTROYED the one that was there — no error, no
 *   collision-safe name, and the Files app reported "Moved 1 item".
 *
 * The contract this locks down: BOTH branches of `move()` pick a unique
 * sibling name in the destination and return the path they actually created.
 * It drives `vfs.move()` — the function the /api/fs route and the Files app
 * call — not the naming helper underneath it.
 *
 *   npm run test:unit -- tests/specs/vfs-move-copy.test.ts
 */
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { LocalFS } from "../../src/os/fs/local-fs";

// ---- the mounted branch (the defect) ----------------------------------------

test("move() into a MOUNTED folder picks a unique sibling instead of clobbering (FR-010)", async () => {
  const { dir, cleanup } = useTestDataDir("vfs-move-mount-collision");
  try {
    vfs.registerMount("/VfsMoveMount", new LocalFS(join(dir, "backend")));
    await vfs.writeText("/VfsMoveMount/src/notes.txt", "the one being moved");
    await vfs.writeText("/VfsMoveMount/dest/notes.txt", "the one already there");

    const to = await vfs.move("/VfsMoveMount/src/notes.txt", "/VfsMoveMount/dest");

    expect(to).toBe("/VfsMoveMount/dest/notes (1).txt");
    // The pre-existing file is untouched — this is the byte the old code lost.
    expect(await vfs.readText("/VfsMoveMount/dest/notes.txt")).toBe("the one already there");
    expect(await vfs.readText("/VfsMoveMount/dest/notes (1).txt")).toBe("the one being moved");
    expect((await vfs.list("/VfsMoveMount/src")).map((e) => e.name)).toEqual([]);
  } finally {
    vfs.unregisterMount("/VfsMoveMount");
    await cleanup();
  }
});

test("move() into a MOUNTED folder keeps the plain name when it is free", async () => {
  const { dir, cleanup } = useTestDataDir("vfs-move-mount-free-name");
  try {
    vfs.registerMount("/VfsMoveFreeMount", new LocalFS(join(dir, "backend")));
    await vfs.writeText("/VfsMoveFreeMount/src/notes.txt", "body");
    await vfs.mkdir("/VfsMoveFreeMount/dest");

    const to = await vfs.move("/VfsMoveFreeMount/src/notes.txt", "/VfsMoveFreeMount/dest");

    expect(to).toBe("/VfsMoveFreeMount/dest/notes.txt");
    expect(await vfs.readText("/VfsMoveFreeMount/dest/notes.txt")).toBe("body");
  } finally {
    vfs.unregisterMount("/VfsMoveFreeMount");
    await cleanup();
  }
});

test("move() into a MOUNTED folder that does not exist yet still lands (no siblings to collide with)", async () => {
  const { dir, cleanup } = useTestDataDir("vfs-move-mount-absent-dest");
  try {
    vfs.registerMount("/VfsMoveNewMount", new LocalFS(join(dir, "backend")));
    await vfs.writeText("/VfsMoveNewMount/src/a.txt", "body");

    const to = await vfs.move("/VfsMoveNewMount/src/a.txt", "/VfsMoveNewMount/fresh");

    expect(to).toBe("/VfsMoveNewMount/fresh/a.txt");
    expect(await vfs.readText("/VfsMoveNewMount/fresh/a.txt")).toBe("body");
  } finally {
    vfs.unregisterMount("/VfsMoveNewMount");
    await cleanup();
  }
});

test("move() still refuses to cross a mount boundary (R5)", async () => {
  const { dir, cleanup } = useTestDataDir("vfs-move-cross-mount");
  try {
    vfs.registerMount("/VfsMoveCrossA", new LocalFS(join(dir, "a")));
    vfs.registerMount("/VfsMoveCrossB", new LocalFS(join(dir, "b")));
    await vfs.writeText("/VfsMoveCrossA/f.txt", "content");
    await vfs.mkdir("/VfsMoveCrossB/dest");

    await expect(vfs.move("/VfsMoveCrossA/f.txt", "/VfsMoveCrossB/dest")).rejects.toThrow(
      "Cannot move across a VFS mount boundary",
    );
    // …and from a mount out to the plain tree.
    await expect(vfs.move("/VfsMoveCrossA/f.txt", "/Documents")).rejects.toThrow(
      "Cannot move across a VFS mount boundary",
    );
    expect(await vfs.readText("/VfsMoveCrossA/f.txt")).toBe("content");
  } finally {
    vfs.unregisterMount("/VfsMoveCrossA");
    vfs.unregisterMount("/VfsMoveCrossB");
    await cleanup();
  }
});

// ---- the unmounted branch (the semantics the mounted one now matches) --------

test("move() on plain paths picks a unique sibling and never overwrites (FR-010)", async () => {
  const { cleanup } = useTestDataDir("vfs-move-plain-collision");
  try {
    await vfs.writeText("/Documents/src/notes.txt", "moved");
    await vfs.writeText("/Documents/dest/notes.txt", "already there");

    expect(await vfs.move("/Documents/src/notes.txt", "/Documents/dest")).toBe("/Documents/dest/notes (1).txt");
    expect(await vfs.readText("/Documents/dest/notes.txt")).toBe("already there");
    expect(await vfs.readText("/Documents/dest/notes (1).txt")).toBe("moved");
  } finally {
    await cleanup();
  }
});

test("copy() on plain paths picks a unique sibling and never overwrites (FR-010)", async () => {
  const { cleanup } = useTestDataDir("vfs-copy-plain-collision");
  try {
    await vfs.writeText("/Documents/dup/a.txt", "original");

    expect(await vfs.copy("/Documents/dup/a.txt", "/Documents/dup")).toBe("/Documents/dup/a (1).txt");
    expect(await vfs.copy("/Documents/dup/a.txt", "/Documents/dup")).toBe("/Documents/dup/a (2).txt");
    expect(await vfs.readText("/Documents/dup/a.txt")).toBe("original");
    expect(await vfs.readText("/Documents/dup/a (2).txt")).toBe("original");
  } finally {
    await cleanup();
  }
});

test("copy() refuses a mount on either side rather than copying lossily (R5)", async () => {
  const { dir, cleanup } = useTestDataDir("vfs-copy-cross-mount");
  try {
    vfs.registerMount("/VfsCopyMount", new LocalFS(join(dir, "backend")));
    await vfs.writeText("/VfsCopyMount/f.txt", "content");

    await expect(vfs.copy("/VfsCopyMount/f.txt", "/VfsCopyMount")).rejects.toThrow(
      "Cannot copy into or out of a VFS mount",
    );
    await expect(vfs.copy("/VfsCopyMount/f.txt", "/Documents")).rejects.toThrow(
      "Cannot copy into or out of a VFS mount",
    );
  } finally {
    vfs.unregisterMount("/VfsCopyMount");
    await cleanup();
  }
});
