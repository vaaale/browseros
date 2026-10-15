// Reproduction: the base server's capability probe and the Supervisor's clone
// layer answered the SAME question — "can I hardlink from the canonical data
// dir into the clone root?" — from DIFFERENT source paths.
//
//   Supervisor (tools/supervisor/lib/worktree.mjs):
//     const source = cloneSource();            // BOS_CLONE_SOURCE || CANONICAL_DATA
//   Probe (src/lib/datafs/probe.ts), before this fix:
//     const dir = dataDir();                   // BOS_DATA_DIR — ignores BOS_CLONE_SOURCE
//     testHardlink(dir, cloneRoot)
//
// On the bastion's single-mount layout the two disagree. `/app/data` and
// `/bos/data-clones` are separate mounts of one ZFS pool, so `link(2)` between
// them fails EXDEV — but `BOS_CLONE_SOURCE=/bos/data` is a second path to the
// very same directory that IS under one mount with the clone root. The
// Supervisor was therefore producing real hardlink clones while Settings
// showed "Hardlink (not available on zfs)" and recommended `copy`.
//
// WHICH APPROACH THIS TEST USES, AND WHY
//
// A real mount boundary cannot be created in-process, so these tests borrow
// one that already exists on the machine (`/dev/shm` vs the repo checkout, via
// crossDeviceRoot) and assert the invariant that was broken: the probe's
// hardlink answer is the one for the cloneSource→cloneRoot pair, NOT the
// dataDir→cloneRoot pair. Both directions are asserted — a probe that merely
// reported the better of the two answers would pass the first test and fail
// the second — and `caps.dir` is pinned to dataDir() because BOS_CLONE_SOURCE
// is not a second data dir, only a second path to the same one.
//
//   npm run test:unit -- tests/datafs/probe-clone-source.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdtempSync, rmSync, mkdirSync, readdirSync } from "fs";
import { crossDeviceRoot } from "./_cross-device";

function useDirs() {
  // Under the repo tree, NOT the temp dir: these tests need the data dir and
  // /dev/shm to be on different filesystems, and on most machines two temp
  // dirs are not.
  mkdirSync(join(process.cwd(), "test-results"), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), "test-results", "datafs-clone-source-"));
  const data = join(root, "data");
  mkdirSync(data, { recursive: true });
  const prev = {
    data: process.env.BOS_DATA_DIR,
    clones: process.env.BOS_DATA_CLONES,
    source: process.env.BOS_CLONE_SOURCE,
  };
  process.env.BOS_DATA_DIR = data;
  // Every ambient path this probe can resolve has to be pinned, not just the
  // one under test: inside a live deployment BOS_CLONE_SOURCE names the real
  // canonical data dir, and the probe writes a scratch file into whatever it
  // names.
  delete process.env.BOS_CLONE_SOURCE;
  // crossDeviceRoot() hands back a directory on a FOREIGN filesystem — usually
  // /dev/shm, which on a container is a small tmpfs — and the caller owns it.
  // Unremoved, every run leaves one behind and the ones these tests fill stay
  // filled; a full /dev/shm then fails the probe with ENOSPC and looks like a
  // capability answer.
  const trash: string[] = [];
  return {
    root,
    data,
    own<T extends string | null>(dir: T): T {
      if (dir) trash.push(dir);
      return dir;
    },
    set(name: "BOS_DATA_CLONES" | "BOS_CLONE_SOURCE", dir: string) {
      process.env[name] = dir;
    },
    cleanup() {
      for (const dir of trash) rmSync(dir, { recursive: true, force: true });
      for (const [name, value] of [
        ["BOS_DATA_DIR", prev.data],
        ["BOS_DATA_CLONES", prev.clones],
        ["BOS_CLONE_SOURCE", prev.source],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function probe() {
  const { detectDataFsCapabilities } = await import("../../src/lib/datafs/probe");
  // Force: capabilities are cached for the life of the process, and a worker
  // is reused across files.
  return detectDataFsCapabilities(true);
}

test("hardlink is reported for the CLONE SOURCE → clone root pair, even when the data dir path cannot cross to it", async () => {
  const dirs = useDirs();
  try {
    const foreign = dirs.own(crossDeviceRoot(dirs.data));
    test.skip(
      foreign === null,
      "no second filesystem available on this machine (tried /dev/shm, /run/shm, os.tmpdir) — the cross-mount case cannot be reproduced here",
    );
    // The bastion's shape: BOS_DATA_DIR is on one mount; BOS_CLONE_SOURCE is a
    // second path to that same data, under one mount with the clone root.
    const source = join(foreign!, "data");
    const clones = join(foreign!, "data-clones");
    mkdirSync(source, { recursive: true });
    mkdirSync(clones, { recursive: true });
    dirs.set("BOS_DATA_CLONES", clones);
    dirs.set("BOS_CLONE_SOURCE", source);

    const caps = await probe();

    expect(
      caps.hardlink,
      "the Supervisor clones FROM BOS_CLONE_SOURCE and can hardlink from there — a probe that measures from BOS_DATA_DIR instead reports `no` and Settings hides a method that already works",
    ).toBe(true);
    expect(caps.methods).toContain("hardlink");
    expect(caps.cloneSourceDiffers, "the UI needs to know the probe measured through an alternate view").toBe(true);
    expect(
      caps.dir,
      "BOS_CLONE_SOURCE is a second path to the same directory, not a second data dir — the reported data dir is still dataDir()",
    ).toBe(dirs.data);
  } finally {
    dirs.cleanup();
  }
});

test("hardlink is NOT reported when the clone source cannot cross to the clone root, even if the data dir could", async () => {
  const dirs = useDirs();
  try {
    const foreign = dirs.own(crossDeviceRoot(dirs.data));
    test.skip(foreign === null, "no second filesystem available on this machine");
    // The mirror image of the test above, and the reason it exists: a probe
    // that simply tried both paths and reported the better answer would pass
    // that one. The contract is narrower — report the pair the clone layer
    // will actually use, whichever way the answer falls.
    const clones = join(dirs.root, "bos-data-clones"); // same mount as the data dir
    mkdirSync(clones, { recursive: true });
    dirs.set("BOS_DATA_CLONES", clones);
    dirs.set("BOS_CLONE_SOURCE", foreign!); // …but the clone source is not

    const caps = await probe();

    expect(
      caps.hardlink,
      "`cp -al` runs from the clone source, so a cross-mount clone source means every clone is a full copy — offering the hardlink farm here is the original EXDEV bug with the paths swapped",
    ).toBe(false);
    expect(caps.methods).not.toContain("hardlink");
    expect(caps.cloneSourceDiffers).toBe(true);
  } finally {
    dirs.cleanup();
  }
});

test("with BOS_CLONE_SOURCE unset the probe measures from the data dir exactly as before", async () => {
  const dirs = useDirs();
  try {
    const clones = join(dirs.root, "bos-data-clones");
    mkdirSync(clones, { recursive: true });
    dirs.set("BOS_DATA_CLONES", clones);

    const caps = await probe();

    expect(caps.hardlink, "the standalone layout must be untouched by this change").toBe(true);
    expect(caps.methods).toContain("hardlink");
    expect(caps.cloneSourceDiffers, "nothing differs when the override is absent").toBe(false);
    expect(caps.dir).toBe(dirs.data);
  } finally {
    dirs.cleanup();
  }
});

test("a clone source directory that does not exist yet is created, probed, and left clean", async () => {
  const dirs = useDirs();
  try {
    const clones = join(dirs.root, "bos-data-clones");
    // First boot through an alternate view: the bind may not have been
    // traversed yet. Answering "hardlink: no" because of a missing mkdir would
    // downgrade a capable deployment to full copies for the life of the
    // process.
    const source = join(dirs.root, "alt-view", "data");
    dirs.set("BOS_DATA_CLONES", clones);
    dirs.set("BOS_CLONE_SOURCE", source);

    const caps = await probe();

    expect(caps.hardlink).toBe(true);
    const leftovers = (dir: string) => readdirSync(dir).filter((n) => n.startsWith(".dfsprobe-"));
    expect(leftovers(source), "probe scratch files must not accumulate in the clone source").toEqual([]);
    expect(leftovers(clones), "…nor in the clone root").toEqual([]);
  } finally {
    dirs.cleanup();
  }
});
