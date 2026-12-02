// The host path of /user-data comes from Docker or from nowhere — never a
// placeholder standing in for a Docker failure.
//
//   npm run test:unit -- tests/bastion/own-mount-source.test.ts
//
// Docker resolves a bind mount's source on the HOST, so the Bastion asks
// Docker where its own /user-data comes from (inspecting its own container)
// and binds every user container's src/, data/, worktrees/ from there:
//
//   // bastion/src/docker.ts
//   export async function resolveOwnMountSource(containerPath) {
//     try { … inspect(os.hostname()) … return mount?.Source ?? null; } catch { return null; }
//   }
//   // bastion/src/index.ts — null means "not in a container": keep the placeholder
//   if (discoveredVolumeBase) cfg.bosVolumeBaseHost = discoveredVolumeBase;
//
// So a Docker error at startup, a Bastion whose hostname is not its container
// id, or a /user-data that is not a mount all fell back to
// `path.resolve("user-data")` — a path inside the Bastion's own filesystem —
// and every user container was then bound to whatever that names on the host:
// the wrong-host-directory incident 024 FR-020 exists to prevent.
//
// Now "not in a container" is decided by the container runtime's own marker
// (/.dockerenv, /run/.containerenv), and only then is the configured default
// used. In a container, anything short of Docker naming the mount's source is
// recorded, and every container creation fails naming that cause.

import { test, expect } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { FakeDocker } from "./_fake-docker";
import { makeConfig } from "./_gateway";
import { createBosContainer, resolveVolumeBaseHost } from "../../bastion/src/docker";
import type { Config } from "../../bastion/src/config";

let docker: FakeDocker;
let restoreDocker: () => void;
let dir: string;
let cfg: Config;
const PLACEHOLDER = "/placeholder/user-data";

test.beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bos-own-mount-"));
  docker = new FakeDocker();
  restoreDocker = docker.install();
  cfg = makeConfig({
    volumeBase: path.join(dir, "users"), bosVolumeBaseHost: PLACEHOLDER, dataDir: path.join(dir, "bastion"),
    containerUid: process.getuid?.(), containerGid: process.getgid?.(),
  });
});
test.afterEach(() => {
  restoreDocker();
  rmSync(dir, { recursive: true, force: true });
});

const inContainer = () => true;
const bastion = () => docker.containers.get(docker.bastionId)!;

test("in a container, the host path is the source Docker reports for /user-data", async () => {
  bastion().mounts = [{ Source: "/srv/bos/user-data", Destination: cfg.volumeBase }];
  await resolveVolumeBaseHost(cfg, { inContainer });
  expect(cfg.bosVolumeBaseHost).toBe("/srv/bos/user-data");
  await createBosContainer("alice", cfg);
  const binds = docker.byName("bos-alice")!.createOpts!.HostConfig!.Binds!;
  expect(binds).toContain("/srv/bos/user-data/alice/data:/app/data");
});

// Each case breaks discovery at startup and then heals Docker — the
// dangerous case: a hiccup at start, everything working when a user signs in.
for (const [why, breakDiscovery, cause] of [
  ["Docker fails to inspect the Bastion's own container", () => {
    docker.failing.add(`inspect ${docker.bastionId}`);
    return () => docker.failing.delete(`inspect ${docker.bastionId}`);
  }, "simulated failure of inspect"],
  ["Docker does not know the Bastion's own container (its hostname is not its id)", () => {
    const self = bastion();
    docker.containers.delete(docker.bastionId);
    return () => docker.containers.set(docker.bastionId, self);
  }, "no such container"],
  ["/user-data is not a mount of the Bastion's container", () => {
    bastion().mounts = [];
    return () => { bastion().mounts = [{ Source: "/srv/bos/user-data", Destination: cfg.volumeBase }]; };
  }, "is not a mount of the Bastion's container"],
] as const) {
  test(`when ${why} at startup, no user container is created — the cause is named, never a placeholder path`, async () => {
    const heal = breakDiscovery();
    await resolveVolumeBaseHost(cfg, { inContainer });
    heal();
    await expect(createBosContainer("alice", cfg)).rejects.toThrow(cause);
    expect(docker.byName("bos-alice")).toBeUndefined();
  });
}

test("outside a container, the configured default is the host path", async () => {
  docker.failing.add(`inspect ${docker.bastionId}`); // never asked
  await resolveVolumeBaseHost(cfg, { inContainer: () => false });
  expect(cfg.bosVolumeBaseHost).toBe(PLACEHOLDER);
  expect(cfg.bosVolumeBaseHostError).toBeUndefined();
});
