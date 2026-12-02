// Reproduction (security, S1 — the defence-in-depth half, Bastion side): BOS
// could not tell a request the Bastion forwarded from one that merely reached
// its port.
//
//   npm run test:unit -- tests/bastion/bastion-proof.test.ts
//
// BOS has no login of its own. Behind the Bastion it treats a request with no
// claim header as a trusted local call (src/lib/secrets/auth-scope.ts,
// isLoopbackOnly) and its same-origin guard passes any request without
// Sec-Fetch-Site — curl's. So anything that reached a user container's port
// 8090 — another user's container on the shared bos-net — was the user.
// Network isolation (user-network-isolation.test.ts) closes that path; this is
// the second wall behind it: the Bastion gives each container a secret of its
// own at creation (env BOS_BASTION_PROOF) and adds it to everything it sends
// there (x-bos-bastion-proof), and the container's front door refuses a
// non-loopback request without it (tests/supervisor/front-door.test.mjs).
//
// Here, the Bastion's half: the proof a container is created with is the one
// the Bastion presents to it — on proxied HTTP, on upgrades, on its own health
// probes — a client cannot supply or overwrite it, each user's is different,
// and a container created without one (by an older Bastion) is recreated at
// its next start, since a container's env cannot change in place.

import { test, expect } from "@playwright/test";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { FakeDocker } from "./_fake-docker";
import { startGateway, makeConfig, request, upgrade } from "./_gateway";
import {
  createBosContainer,
  startUserContainer,
  fetchSupervisorHealth,
  waitForHealthy,
  _setContainerOriginForTests,
} from "../../bastion/src/docker";
import type { Config } from "../../bastion/src/config";

const PROOF_ENV = "BOS_BASTION_PROOF";
const PROOF_HEADER = "x-bos-bastion-proof";

function tmpConfig(): { cfg: Config; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bos-proof-"));
  const cfg = makeConfig({ volumeBase: path.join(dir, "users"), bosVolumeBaseHost: path.join(dir, "users"), dataDir: path.join(dir, "bastion"),
    // The container's account is this process's, so handing worktrees/ and
    // data-clones/ to it works whoever runs the suite.
    containerUid: process.getuid?.(), containerGid: process.getgid?.() });
  return { cfg, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The proof a container was created with, read back from its env. */
async function createdProof(docker: FakeDocker, username: string, cfg: Config): Promise<string> {
  await createBosContainer(username, cfg);
  const env = docker.byName(`bos-${username}`)!.Env;
  const entry = env.find((e) => e.startsWith(`${PROOF_ENV}=`));
  expect(entry, `bos-${username} was created without ${PROOF_ENV}`).toBeDefined();
  return entry!.slice(PROOF_ENV.length + 1);
}

test("each user's container gets its own proof, and the Bastion presents exactly that one when it forwards", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    const alice = await createdProof(docker, "alice", cfg);
    const bob = await createdProof(docker, "bob", cfg);
    expect(alice.length).toBeGreaterThanOrEqual(32);
    expect(alice).not.toBe(bob);

    const gw = await startGateway(cfg, ["alice"]);
    try {
      const res = await request(gw, {
        path: "/api/fs?op=list&path=/",
        // A client — or another container — cannot supply the proof itself.
        headers: { cookie: `bos_session=${gw.session("alice")}`, [PROOF_HEADER]: bob },
      });
      expect(res.status).toBe(200);
      expect(gw.seen[0].headers[PROOF_HEADER]).toBe(alice);

      const status = await upgrade(gw, {
        path: "/__supervisor/services/terminal/ws",
        headers: { cookie: `bos_session=${gw.session("alice")}` },
      });
      expect(status).toContain("101");
      expect(gw.seen.find((s) => s.upgrade)!.headers[PROOF_HEADER]).toBe(alice);
    } finally {
      await gw.close();
    }
  } finally {
    restore();
    cleanup();
  }
});

test("the Bastion's own probes of a container carry its proof", async () => {
  const docker = new FakeDocker();
  const restoreDocker = docker.install();
  const { cfg, cleanup } = tmpConfig();
  const proof = await createdProof(docker, "carol", cfg);
  // A container whose front door refuses anything without the proof.
  const server = http.createServer((req, res) => {
    if (req.headers[PROOF_HEADER] !== proof) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, serving: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const restoreOrigin = _setContainerOriginForTests(() => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  try {
    expect(await fetchSupervisorHealth("carol", cfg)).toMatchObject({ ok: true });
    await waitForHealthy("carol", cfg, 5_000);
  } finally {
    restoreOrigin();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreDocker();
    cleanup();
  }
});

test("a stopped container created without a proof is recreated with one at its next start, not restarted as it was", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    const old = docker.addContainer("bos-ivan", { running: false, networks: ["bos-net"], env: ["BOS_BASTION=1", "BOS_DATA_DIR=/app/data"] });

    await startUserContainer("ivan", cfg);

    const now = docker.byName("bos-ivan")!;
    expect(now.Id).not.toBe(old.Id);
    expect(now.running).toBe(true);
    expect(now.Env.some((e) => e.startsWith(`${PROOF_ENV}=`))).toBe(true);
  } finally {
    restore();
    cleanup();
  }
});

test("a container that already has its proof is started as it is, not recreated", async () => {
  const docker = new FakeDocker();
  const restore = docker.install();
  const { cfg, cleanup } = tmpConfig();
  try {
    await createBosContainer("judy", cfg);
    const created = docker.byName("bos-judy")!;

    await startUserContainer("judy", cfg);

    expect(docker.byName("bos-judy")!.Id).toBe(created.Id);
    expect(docker.calls.filter((c) => c === "createContainer bos-judy")).toHaveLength(1);
  } finally {
    restore();
    cleanup();
  }
});
