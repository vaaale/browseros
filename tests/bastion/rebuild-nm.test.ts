// Reproduction: "Rebuild dependencies" (`rebuild-nm`) could never rebuild.
//
//   npm run test:unit -- tests/bastion/rebuild-nm.test.ts
//
// bastion/src/provision.ts removed the node_modules volume while the user's
// container — merely stopped — still mounted it:
//
//   const info = await inspectContainer(containerName(username));
//   if (info?.State.Running) await stopContainer(info.Id);
//   await removeNmVolume(username);      // Docker: 409 "volume is in use"
//   await createNmVolume(username);
//   if (info) await removeContainer(info.Id);
//
// Docker refuses to remove a volume any container mounts, running or not. The
// 409 used to be swallowed by removeNmVolume, so the op "succeeded" and the
// old node_modules came straight back; since only a 404 reads as "absent" it
// fails the op instead. Either way nothing was ever rebuilt. It also removed
// the container without the check that it is one the Bastion created for
// that user.
//
// Expected: the container goes first (only ever the user's own), then the
// volume, then both are recreated through the one creation path — a fresh,
// empty volume; a container carrying this Bastion's proof on the user's own
// network; src/ and data/ untouched. The FakeDocker refuses to remove a
// volume a container still mounts (409), as the daemon does.

import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeDocker } from "./_fake-docker";
import { startBastion, type Bastion } from "./_bastion-harness";
import { clearInstanceState } from "../../bastion/src/lifecycle";
import { createBosContainer, createNmVolume, startContainer, userNetworkName, volumeName } from "../../bastion/src/docker";
import { deprovisionUser, reprovisionRebuildNm } from "../../bastion/src/provision";
import { PROOF_ENV } from "../../bastion/src/gateway-contract.cjs";
import { proofFor } from "../../bastion/src/bastion-proof";

let docker: FakeDocker;
let restoreDocker: () => void;
let b: Bastion;

test.beforeEach(async () => {
  docker = new FakeDocker();
  restoreDocker = docker.install();
  b = await startBastion({
    users: { carol: { password: "carol-password", admin: false } },
    cfg: { containerUid: process.getuid?.(), containerGid: process.getgid?.() },
  });
});
test.afterEach(async () => {
  clearInstanceState("carol");
  await b.close();
  restoreDocker();
});

const userDir = () => path.join(b.cfg.volumeBase, "carol");

/** Carol as a provision leaves her: src/ and data/ with her files, the
 *  node_modules volume, and her container — mounting it — running. */
async function provisionedCarol(): Promise<string> {
  for (const [dir, file] of [["src", "package.json"], ["data", "notes.md"]]) {
    mkdirSync(path.join(userDir(), dir), { recursive: true });
    writeFileSync(path.join(userDir(), dir, file), `carol's ${file}`);
  }
  await createNmVolume("carol");
  const id = await createBosContainer("carol", b.cfg);
  await startContainer(id);
  return id;
}

test("Rebuild dependencies removes the container before its volume, and recreates both through the one creation path", async () => {
  const oldId = await provisionedCarol();
  docker.calls.length = 0;
  const carol = await b.login("carol", "carol-password");

  const r = await b.request("POST", "/account/reprovision", { cookie: carol, body: { operation: "rebuild-nm" } });

  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const order = docker.calls.filter((c) => /^(remove |removeVolume|createVolume|createContainer|start )/.test(c));
  expect(order).toEqual([
    `remove ${oldId}`,
    `removeVolume ${volumeName("carol")}`,
    `createVolume ${volumeName("carol")}`,
    "createContainer bos-carol",
    expect.stringMatching(/^start ctr/),
  ]);

  const fresh = docker.byName("bos-carol")!;
  expect(fresh.Id).not.toBe(oldId);
  expect(fresh.running).toBe(true);
  expect(fresh.volumes).toEqual([volumeName("carol")]);
  expect(docker.volumes.has(volumeName("carol"))).toBe(true);
  expect(fresh.Env).toContain(`${PROOF_ENV}=${proofFor("carol", b.cfg)}`);
  expect(Object.keys(fresh.networks)).toEqual([userNetworkName("carol")]);
  expect(docker.members(userNetworkName("carol")).sort()).toEqual(["bastion", "bos-carol"]);

  expect(readFileSync(path.join(userDir(), "src", "package.json"), "utf8")).toBe("carol's package.json");
  expect(readFileSync(path.join(userDir(), "data", "notes.md"), "utf8")).toBe("carol's notes.md");
});

test("with no container yet, Rebuild dependencies recreates the volume and creates the container", async () => {
  docker.volumes.add(volumeName("carol"));

  await reprovisionRebuildNm("carol", b.cfg);

  expect(docker.calls.filter((c) => /Volume/.test(c))).toEqual([`removeVolume ${volumeName("carol")}`, `createVolume ${volumeName("carol")}`]);
  expect(docker.byName("bos-carol")?.running).toBe(true);
});

// Compose names containers <project>-<service>-N: under a project named "bos",
// Keycloak's is bos-keycloak-1 — the name a user called "keycloak-1" would get.
for (const [op, run] of [
  ["Rebuild dependencies", (cfg: Bastion["cfg"]) => reprovisionRebuildNm("keycloak-1", cfg)],
  ["a deprovision", (cfg: Bastion["cfg"]) => deprovisionUser("keycloak-1", cfg, { wipeSrc: false, wipeData: false, wipeNm: true })],
] as const) {
  test(`${op} never stops or removes a container the Bastion did not create`, async () => {
    const keycloak = docker.addContainer("bos-keycloak-1", { running: true, networks: ["bos-net"], env: ["KC_DB=dev-file"] });

    await expect(run(b.cfg)).rejects.toThrow(/not a container the Bastion created/);

    expect(docker.containers.get(keycloak.Id)?.running).toBe(true);
    expect(docker.calls.filter((c) => c.startsWith("stop ") || c.startsWith("remove"))).toEqual([]);
    expect(existsSync(path.join(b.cfg.volumeBase, "keycloak-1"))).toBe(false);
  });
}
