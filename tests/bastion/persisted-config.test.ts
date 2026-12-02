// A damaged config.json is an error naming it — never "no settings", and
// never overwritten.
//
//   npm run test:unit -- tests/bastion/persisted-config.test.ts
//
// The Bastion's portal settings (image, base ref, Keycloak client, public URL…)
// live in <dataDir>/config.json, and every read of it gave every failure the
// answer "empty":
//
//   // bastion/src/config.ts
//   function readPersistedConfig(dataDir) { try { … JSON.parse(raw) } catch { return {}; } }
//   export function saveConfig(dataDir, patch) {
//     let existing = {};
//     try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* start fresh */ }
//     …
//     fs.writeFileSync(file, JSON.stringify(existing, null, 2));
//   }
//
// So a config.json that did not parse (or could not be read) started the
// Bastion on env defaults without a word, the admin page showed those defaults
// as the settings, and the next Save wrote the one changed field over the file
// — every other setting gone — and not even atomically.
//
// Now only ENOENT is "no file": anything else fails start-up, the admin page's
// read and a save, each naming the file; a save is a read-merge-write of the
// file as it is, temp-then-rename.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { loadConfig } from "../../bastion/src/config";
import { startBastion, makeDataDir, type Bastion } from "./_bastion-harness";

const configFile = (dataDir: string) => path.join(dataDir, "config.json");

/** loadConfig() over `dataDir`, with the env it reads restored afterwards. */
function loadConfigFrom(dataDir: string) {
  const saved = { BASTION_DATA_DIR: process.env.BASTION_DATA_DIR, JWT_SECRET: process.env.JWT_SECRET, BOS_IMAGE: process.env.BOS_IMAGE };
  process.env.BASTION_DATA_DIR = dataDir;
  process.env.JWT_SECRET = "test-jwt-secret";
  delete process.env.BOS_IMAGE;
  try {
    return loadConfig();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test.describe("start-up", () => {
  test("no config.json is no persisted settings", async () => {
    const dir = await makeDataDir("cfg");
    try {
      expect(loadConfigFrom(dir).bosImage).toBe("browseros:latest");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("the persisted settings are read", async () => {
    const dir = await makeDataDir("cfg");
    try {
      await fs.writeFile(configFile(dir), JSON.stringify({ bosImage: "browseros:custom" }));
      expect(loadConfigFrom(dir).bosImage).toBe("browseros:custom");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  for (const [what, content] of [["not JSON", "{ not json"], ["not an object", "[1, 2]"]] as const) {
    test(`a config.json that is ${what} stops start-up, naming it`, async () => {
      const dir = await makeDataDir("cfg");
      try {
        await fs.writeFile(configFile(dir), content);
        expect(() => loadConfigFrom(dir)).toThrow(configFile(dir));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test.describe("the admin portal's settings", () => {
  let b: Bastion;
  let root: string;
  test.beforeEach(async () => {
    b = await startBastion({ users: { root: { password: "root-password", admin: true } } });
    root = await b.login("root", "root-password");
  });
  test.afterEach(async () => {
    await b.close();
  });

  test("a save keeps every other setting in the file", async () => {
    await fs.writeFile(configFile(b.dataDir), JSON.stringify({ bosImage: "browseros:custom", bosBaseRef: "release" }));
    expect((await b.request("PUT", "/admin/config", { cookie: root, body: { bosBaseRef: "main" } })).status).toBe(200);
    expect(JSON.parse(await fs.readFile(configFile(b.dataDir), "utf8"))).toEqual({ bosImage: "browseros:custom", bosBaseRef: "main" });
  });

  test("a damaged config.json is never overwritten by a save — the save fails naming it", async () => {
    await fs.writeFile(configFile(b.dataDir), "{ not json");
    const r = await b.request("PUT", "/admin/config", { cookie: root, body: { bosImage: "browseros:other" } });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).toContain(configFile(b.dataDir));
    expect(await fs.readFile(configFile(b.dataDir), "utf8")).toBe("{ not json");
  });

  test("a damaged config.json is an error on the settings page, never the defaults shown as the settings", async () => {
    await fs.writeFile(configFile(b.dataDir), "{ not json");
    const r = await b.request("GET", "/admin/config", { cookie: root });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).toContain(configFile(b.dataDir));
  });
});
