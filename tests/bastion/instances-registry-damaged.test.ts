// A damaged instances.json is said, naming it — and the registry is rebuilt
// from Docker, because it is only a cache of what Docker knows.
//
//   npm run test:unit -- tests/bastion/instances-registry-damaged.test.ts
//
//   // bastion/src/lifecycle.ts
//   function loadInstancesFromDisk(cfg) {
//     try { … JSON.parse(fs.readFileSync(file, "utf8")) … } catch { /* no file yet */ }
//   }
//
// Every failure read as "no file yet": a registry that did not parse, could not
// be read or was not a list started the Bastion with an empty one, and the
// next persist replaced the file — with nothing in any log to say it happened.
//
// The choice: instances.json is a cache. Every entry in it is re-derived from
// Docker at start (reconcileOnStartup lists every container the Bastion
// created for a user, and every login re-inspects by name), so failing start-up
// over it would take sign-in away from every user for a file the Bastion can
// rebuild. Only ENOENT is "no file yet"; anything else is logged with its cause
// and the file named, the registry starts empty, and reconcileOnStartup
// rebuilds it — then persists a good one over the damaged file.

import { test, expect } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { FakeDocker } from "./_fake-docker";
import { makeConfig } from "./_gateway";
import { freshModule } from "../services/_fresh-module";
import type { Config } from "../../bastion/src/config";

type Lifecycle = typeof import("../../bastion/src/lifecycle");

let dir: string;
let cfg: Config;
let file: string;
let docker: FakeDocker;
let restoreDocker: () => void;
let logged: string[];
let originalError: typeof console.error;

test.beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bos-instances-damaged-"));
  cfg = makeConfig({ volumeBase: path.join(dir, "users"), bosVolumeBaseHost: path.join(dir, "users"), dataDir: dir });
  file = path.join(dir, "instances.json");
  docker = new FakeDocker();
  restoreDocker = docker.install();
  logged = [];
  originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ")); };
});
test.afterEach(() => {
  console.error = originalError;
  restoreDocker();
  rmSync(dir, { recursive: true, force: true });
});

/** A fresh lifecycle module (its registry is module state), started over `dir`. */
function startLifecycle(): Lifecycle {
  const mod = freshModule<Lifecycle>(require.resolve("../../bastion/src/lifecycle"));
  mod.initLifecycle(cfg, { getUser: async () => null });
  mod.stopHealthMonitor();
  return mod;
}

for (const [what, content] of [["not JSON", "{ not json"], ["not a list of instances", JSON.stringify({ alex: "running" })]] as const) {
  test(`an instances.json that is ${what} is said, naming it, and rebuilt from Docker`, async () => {
    writeFileSync(file, content);
    docker.addContainer("bos-carol", { running: true, networks: ["bos-net"] });

    const lifecycle = startLifecycle();
    expect(logged.join("\n")).toContain(file);
    expect(lifecycle.getAllInstances()).toEqual([]);

    await lifecycle.reconcileOnStartup(cfg);
    expect(lifecycle.getInstanceState("carol")?.status).toBe("running");
    const persisted = JSON.parse(readFileSync(file, "utf8")) as { username: string }[];
    expect(persisted.map((s) => s.username)).toEqual(["carol"]);
  });
}

test("no instances.json is an empty registry, and nothing to say", () => {
  const lifecycle = startLifecycle();
  expect(lifecycle.getAllInstances()).toEqual([]);
  expect(logged).toEqual([]);
});

test("a good instances.json is loaded, every entry 'unknown' until reconciled", () => {
  writeFileSync(file, JSON.stringify([{ username: "carol", status: "running", lastActive: 1 }]));
  const lifecycle = startLifecycle();
  expect(lifecycle.getInstanceState("carol")?.status).toBe("unknown");
  expect(logged).toEqual([]);
});
