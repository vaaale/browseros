// Only Docker's "absent" answers are absence: a daemon that fails is a failure.
//
//   npm run test:unit -- tests/bastion/docker-absence.test.ts
//
// The Bastion's container helpers read EVERY error as the harmless answer:
//
//   // bastion/src/docker.ts
//   export async function inspectContainer(nameOrId) {
//     try { return await docker.getContainer(nameOrId).inspect(); } catch { return null; }
//   }
//   await c.stop({ t: 10 }).catch(() => { /* already stopped */ });
//   await c.remove({ force: true }).catch(() => { /* already gone */ });
//   try { await vol.remove(); } catch { /* already gone */ }
//
//   // bastion/src/lifecycle.ts — stopInstance
//   const info = await inspectContainer(containerName(username)).catch(() => null);
//   await stopContainer(info.Id).catch(console.error);
//   log(username, "Container stopped.", _cfg);
//
// So when the daemon failed, a container that could not be stopped was logged
// "Container stopped." and recorded stopped, and one Docker could not inspect
// was "not running". Whatever came next went ahead on that: a user's
// **Wipe data** deleted data/ under their still-running BOS, an admin's Stop
// answered ok, and createBosContainer skipped evicting the container of that
// name — the one check that it only ever replaces a container it created.
//
// Now absence is 404 (and, for a stop, 304 "already stopped"); anything else
// reaches the caller. Docker is the in-memory FakeDocker, failing on request.

import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeDocker, type FakeContainer } from "./_fake-docker";
import { startBastion, type Bastion } from "./_bastion-harness";
import { clearInstanceState, getInstanceState, stopInstance } from "../../bastion/src/lifecycle";
import { createBosContainer, removeContainer, removeNmVolume, stopContainer } from "../../bastion/src/docker";

let docker: FakeDocker;
let restoreDocker: () => void;
let b: Bastion;
let carolContainer: FakeContainer;

test.beforeEach(async () => {
  docker = new FakeDocker();
  restoreDocker = docker.install();
  carolContainer = docker.addContainer("bos-carol", { running: true, networks: ["bos-user-carol"] });
  b = await startBastion({
    users: { root: { password: "root-password", admin: true }, carol: { password: "carol-password", admin: false } },
    // As index.ts wires it.
    instances: { stop: stopInstance },
    cfg: { containerUid: process.getuid?.(), containerGid: process.getgid?.() },
  });
});
test.afterEach(async () => {
  clearInstanceState("carol");
  await b.close();
  restoreDocker();
});

const carolData = () => path.join(b.cfg.volumeBase, "carol", "data");

test("Wipe data leaves data/ alone when the container could not be stopped", async () => {
  mkdirSync(carolData(), { recursive: true });
  writeFileSync(path.join(carolData(), "notes.md"), "keep me");
  docker.failing.add(`stop ${carolContainer.Id}`);
  const carol = await b.login("carol", "carol-password");

  const r = await b.request("POST", "/account/wipe-data", { cookie: carol, body: { confirm: true } });

  expect(r.status).toBe(500);
  expect(JSON.stringify(r.body)).toContain("simulated failure of stop");
  expect(existsSync(path.join(carolData(), "notes.md"))).toBe(true);
  expect(carolContainer.running).toBe(true);
  expect(getInstanceState("carol")?.status).not.toBe("stopped");
});

test("an admin's Stop fails when Docker cannot say whether the container runs — never 'not running'", async () => {
  docker.failing.add("inspect bos-carol");
  const root = await b.login("root", "root-password");

  const r = await b.request("POST", "/admin/instances/carol/stop", { cookie: root, body: {} });

  expect(r.status).toBe(500);
  expect(JSON.stringify(r.body)).toContain("simulated failure of inspect");
  expect(getInstanceState("carol")?.status).not.toBe("stopped");
});

test("stopping a container that is not there, or already stopped, is not an error", async () => {
  await stopInstance("nobody", "test");
  expect(getInstanceState("nobody")?.status).toBe("stopped");
  clearInstanceState("nobody");

  carolContainer.running = false;
  await stopContainer(carolContainer.Id); // the daemon answers 304
  await removeContainer("no-such-container"); // 404
  await removeNmVolume("carol"); // 404: no such volume
});

test("removing a container or a volume the daemon fails on is an error", async () => {
  docker.failing.add(`remove ${carolContainer.Id}`);
  await expect(removeContainer(carolContainer.Id)).rejects.toThrow("simulated failure of remove");
  docker.volumes.add("bos-nm-carol");
  docker.failing.add("removeVolume bos-nm-carol");
  await expect(removeNmVolume("carol")).rejects.toThrow("simulated failure of removeVolume");
});

test("createBosContainer creates nothing when Docker cannot say whether a container of that name exists", async () => {
  docker.failing.add("inspect bos-dave");
  await expect(createBosContainer("dave", b.cfg)).rejects.toThrow("simulated failure of inspect");
  expect(docker.calls.filter((c) => c.startsWith("createContainer"))).toEqual([]);
});
