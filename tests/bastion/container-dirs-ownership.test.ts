// worktrees/ and data-clones/ are handed to the container's account — or the
// container is not created.
//
//   npm run test:unit -- tests/bastion/container-dirs-ownership.test.ts
//
// createBosContainer makes `<user>/worktrees` and `<user>/data-clones` (the
// Supervisor's preview worktrees and DataFS clones, bound at /worktrees and
// /bos/data-clones) as root, then gave them to the container's account:
//
//   // bastion/src/docker.ts
//   fs.mkdirSync(dir, { recursive: true });
//   await execAsync("chown", [`${uid}:${gid}`, dir]).catch(() => {});
//
// A chown that failed was swallowed: the container started with both
// directories root-owned, and the Supervisor — running as BOS_UID — failed
// every preview later, inside the container, with EACCES and no trace of why.
// And `chown` (no -h) follows a link at the name, so whatever a link there
// pointed at was handed to the container's account by root — the one thing
// the Bastion's no-follow rule (user-files.ts, docker-entrypoint.sh) exists to
// prevent.
//
// Now each directory is made without following links (a link there is
// refused, naming it), handed over with lchown, and any failure rejects
// createBosContainer before a container exists.
//
// Docker is the in-memory FakeDocker (tests/bastion/_fake-docker.ts).

import { test, expect } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { FakeDocker } from "./_fake-docker";
import { makeConfig } from "./_gateway";
import { createBosContainer } from "../../bastion/src/docker";
import type { Config } from "../../bastion/src/config";

const UID = process.getuid?.() ?? 1000;
const GID = process.getgid?.() ?? 1000;

let docker: FakeDocker;
let restoreDocker: () => void;
let dir: string;

function cfgFor(overrides: Partial<Config> = {}): Config {
  const users = path.join(dir, "users");
  return makeConfig({ volumeBase: users, bosVolumeBaseHost: users, dataDir: path.join(dir, "bastion"), containerUid: UID, containerGid: GID, ...overrides });
}

test.beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bos-container-dirs-"));
  docker = new FakeDocker();
  restoreDocker = docker.install();
});
test.afterEach(() => {
  restoreDocker();
  rmSync(dir, { recursive: true, force: true });
});

test("worktrees/ and data-clones/ are real directories owned by the container's account", async () => {
  const cfg = cfgFor();
  await createBosContainer("alice", cfg);
  for (const sub of ["worktrees", "data-clones"]) {
    const st = lstatSync(path.join(cfg.volumeBase, "alice", sub));
    expect(st.isDirectory(), sub).toBe(true);
    expect([st.uid, st.gid], sub).toEqual([UID, GID]);
  }
  expect(docker.byName("bos-alice")).toBeTruthy();
});

test("a chown that fails stops the container from being created, naming the directory", async () => {
  test.skip(UID === 0, "root may hand a directory to any account — the failure cannot be provoked");
  // An account this (unprivileged) test process cannot give a directory to.
  const cfg = cfgFor({ containerUid: UID + 1, containerGid: GID });
  await expect(createBosContainer("alice", cfg)).rejects.toThrow(path.join(cfg.volumeBase, "alice", "worktrees"));
  expect(docker.byName("bos-alice")).toBeUndefined();
});

test("a link at worktrees/ is refused, never followed", async () => {
  const cfg = cfgFor();
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  mkdirSync(path.join(cfg.volumeBase, "alice"), { recursive: true });
  symlinkSync(outside, path.join(cfg.volumeBase, "alice", "worktrees"));

  await expect(createBosContainer("alice", cfg)).rejects.toThrow(/worktrees is a symbolic link/);
  expect(docker.byName("bos-alice")).toBeUndefined();
});
