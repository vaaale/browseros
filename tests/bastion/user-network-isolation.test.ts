// Reproduction (security, S1 — the network half): one user could fully
// control another user's BOS.
//
//   npm run test:unit -- tests/bastion/user-network-isolation.test.ts
//
// Every user container was created on the one shared `bos-net` bridge
// (bastion/src/docker.ts: `HostConfig: { NetworkMode: cfg.bosNet }`), and a
// Docker bridge lets its members talk to each other. BOS has no login of its
// own — behind the Bastion it trusts what arrives — so from Alice's container
// (run_command, an item plugin, the agent):
//
//   curl 'http://bos-bob:8090/api/fs?op=list&path=/'
//
// listed Bob's files, and writes and `/__supervisor/*` (promote, branches)
// passed the same way. Keycloak sat on the same bridge.
//
// The contract: each user's container is on a network of its OWN, whose only
// other member is the Bastion — so it reaches the Bastion and the internet
// (an ordinary bridge, not `Internal`), never another user's container — and
// containers an older Bastion left on `bos-net` are moved off it, both when the
// Bastion starts (running or not) and on the one path every start takes. A
// container that cannot be moved off is stopped rather than left reachable.
//
// Docker is the in-memory FakeDocker (tests/bastion/_fake-docker.ts); no real
// network is created.

import { test, expect } from "@playwright/test";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { FakeDocker } from "./_fake-docker";
import { makeConfig } from "./_gateway";
import { createBosContainer, startUserContainer, userNetworkName, _setContainerOriginForTests } from "../../bastion/src/docker";
import { getOrProvision, reconcileOnStartup, initLifecycle, stopHealthMonitor, _setInstanceStateForTests } from "../../bastion/src/lifecycle";
import { reprovisionRestart, deprovisionUser } from "../../bastion/src/provision";
import { proofFor } from "../../bastion/src/bastion-proof";
import type { Config } from "../../bastion/src/config";

function tmpConfig(): { cfg: Config; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bos-net-isolation-"));
  const cfg = makeConfig({ volumeBase: path.join(dir, "users"), bosVolumeBaseHost: path.join(dir, "users"), dataDir: path.join(dir, "bastion"),
    // The container's account is this process's, so handing worktrees/ and
    // data-clones/ to it works whoever runs the suite.
    containerUid: process.getuid?.(), containerGid: process.getgid?.() });
  return { cfg, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A loopback server answering /api/health — the container, as waitForHealthy sees it. */
async function healthyContainer(): Promise<{ restore: () => Promise<void> }> {
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end("{}"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const restoreOrigin = _setContainerOriginForTests(() => `http://127.0.0.1:${port}`);
  return {
    restore: async () => {
      restoreOrigin();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a new user's container is created on its own network, never the shared one, and the Bastion joins it", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    await createBosContainer("alice", cfg);
    const alice = docker.byName("bos-alice")!;
    expect(alice.createOpts?.HostConfig?.NetworkMode).toBe(userNetworkName("alice"));
    expect(Object.keys(alice.networks)).toEqual([userNetworkName("alice")]);

    // An ordinary bridge: the container still reaches the internet (models,
    // npm, run_command), it just has no neighbour but the Bastion.
    const network = docker.networks.get(userNetworkName("alice"))!;
    expect(network.opts.Driver).toBe("bridge");
    expect(network.opts.Internal).toBeFalsy();

    expect(docker.members(userNetworkName("alice")).sort()).toEqual(["bastion", "bos-alice"]);
  } finally {
    restore();
    cleanup();
  }
});

test("two users' containers share no network — the Bastion is the only member they have in common", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    await createBosContainer("alice", cfg);
    await createBosContainer("bob", cfg);
    const reach = (who: string): Set<string> => {
      const c = docker.byName(`bos-${who}`)!;
      return new Set(Object.keys(c.networks).flatMap((n) => docker.members(n)));
    };
    expect(reach("alice").has("bos-bob")).toBe(false);
    expect(reach("bob").has("bos-alice")).toBe(false);
    expect(docker.members("bos-net")).toEqual(["bastion"]);
  } finally {
    restore();
    cleanup();
  }
});

test("on Bastion start, containers an older Bastion left on bos-net are moved onto their own network", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    docker.addContainer("bos-carol", { running: true, networks: ["bos-net"] });
    docker.addContainer("bos-erin", { running: false, networks: ["bos-net"] });

    await reconcileOnStartup(cfg);

    for (const who of ["carol", "erin"]) {
      const c = docker.byName(`bos-${who}`)!;
      expect(Object.keys(c.networks), who).toEqual([userNetworkName(who)]);
      expect(docker.members(userNetworkName(who)).sort()).toEqual(["bastion", `bos-${who}`]);
    }
    expect(docker.members("bos-net")).toEqual(["bastion"]);
    // Moving is done live; a running container keeps running.
    expect(docker.byName("bos-carol")!.running).toBe(true);
  } finally {
    restore();
    cleanup();
  }
});

test("a running container that cannot be moved off bos-net is stopped, not left reachable", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    docker.addContainer("bos-frank", { running: true, networks: ["bos-net"] });
    docker.failDisconnectFrom.add("bos-net");

    await reconcileOnStartup(cfg);

    expect(docker.byName("bos-frank")!.running).toBe(false);
  } finally {
    restore();
    cleanup();
  }
});

test("starting a stopped container still on bos-net moves it onto its own network first", async () => {
  const docker = new FakeDocker();
  const restoreDocker = docker.install();
  const { cfg, cleanup } = tmpConfig();
  const container = await healthyContainer();
  // Lifecycle starts only a known user's container (it asks the user store).
  initLifecycle(cfg, { getUser: async (u) => (u === "dave" ? { username: u, isAdmin: false } : null) });
  stopHealthMonitor();
  const restoreState = _setInstanceStateForTests("dave", { status: "stopped", lastActive: 0 });
  try {
    // Created with its proof (so it is not recreated — bastion-proof.test.ts),
    // but by a Bastion that still put it on bos-net.
    const dave = docker.addContainer("bos-dave", {
      running: false,
      networks: ["bos-net"],
      env: ["BOS_BASTION=1", `BOS_BASTION_PROOF=${proofFor("dave", cfg)}`],
    });

    await getOrProvision("dave", cfg);

    const started = docker.byName("bos-dave")!;
    expect(started.running).toBe(true);
    expect(Object.keys(started.networks)).toEqual([userNetworkName("dave")]);
    expect(docker.members(userNetworkName("dave")).sort()).toEqual(["bastion", "bos-dave"]);
    // Moved BEFORE it started, so it never came up on the shared bridge.
    const startAt = docker.calls.indexOf(`start ${dave.Id}`);
    const leftAt = docker.calls.findIndex((c) => c.startsWith("disconnect") && c.endsWith(" bos-net") && c.includes(dave.Id));
    expect(leftAt).toBeGreaterThanOrEqual(0);
    expect(startAt).toBeGreaterThan(leftAt);
  } finally {
    restoreState();
    await container.restore();
    restoreDocker();
    cleanup();
  }
});

test("re-provision restarts go through the same start path — a container on bos-net is moved before it starts", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    docker.addContainer("bos-hank", { running: true, networks: ["bos-net"] });

    await reprovisionRestart("hank", cfg);

    const hank = docker.byName("bos-hank")!;
    expect(hank.running).toBe(true);
    expect(Object.keys(hank.networks)).toEqual([userNetworkName("hank")]);
  } finally {
    restore();
    cleanup();
  }
});

test("removing a user's container removes their network too — a deleted user keeps no address pool", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    await createBosContainer("gina", cfg);
    expect(docker.networks.has(userNetworkName("gina"))).toBe(true);

    await deprovisionUser("gina", cfg, { wipeSrc: false, wipeData: false, wipeNm: false });

    expect(docker.byName("bos-gina")).toBeUndefined();
    expect(docker.networks.has(userNetworkName("gina"))).toBe(false);
    expect(Object.keys(docker.containers.get(docker.bastionId)!.networks)).toEqual(["bos-net"]);
  } finally {
    restore();
    cleanup();
  }
});

// Compose names its containers <project>-<service>-N: under a project named
// "bos", the Bastion's own container is bos-bastion-1 and Keycloak's
// bos-keycloak-1 — names that look like user containers. Moving one onto a
// "user network" (and off bos-net) or stopping it would cut the Bastion off.
test("on Bastion start, a bos-* container the Bastion did not create is left alone", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    docker.addContainer("bos-keycloak-1", { running: true, networks: ["bos-net"], env: ["KEYCLOAK_ADMIN=admin"] });

    await reconcileOnStartup(cfg);

    const keycloak = docker.byName("bos-keycloak-1")!;
    expect(keycloak.running).toBe(true);
    expect(Object.keys(keycloak.networks)).toEqual(["bos-net"]);
    expect(docker.networks.has(userNetworkName("keycloak-1"))).toBe(false);
  } finally {
    restore();
    cleanup();
  }
});

test("a user whose name matches a container the Bastion did not create cannot make it move or vanish", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    docker.addContainer("bos-keycloak-1", { running: true, networks: ["bos-net"], env: ["KEYCLOAK_ADMIN=admin"] });

    await expect(startUserContainer("keycloak-1", cfg)).rejects.toThrow(/not .*created/);

    const keycloak = docker.byName("bos-keycloak-1")!;
    expect(keycloak.running).toBe(true);
    expect(Object.keys(keycloak.networks)).toEqual(["bos-net"]);
  } finally {
    restore();
    cleanup();
  }
});
