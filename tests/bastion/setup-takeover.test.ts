// Anyone on the internet could make themselves the Bastion's admin again.
//   npm run test:unit -- tests/bastion/setup-takeover.test.ts
//
// `POST /setup` is unauthenticated by design: it is how a fresh deployment
// gets its first admin. It was gated on "is there an admin?":
//
//   // routers/setup.ts
//   if (await provider.adminExists()) { res.status(409)…; return; }
//   await provider.createUser(adminUser, password, true);
//
// and three things could make that answer "no" on a live deployment:
//
//   1. Deleting a user had no last-admin check (auth/simple.ts):
//        async deleteUser(username) { …; delete this.users[username]; this.save(); }
//      so an admin deleting the last admin — themselves included — reopened
//      setup to the whole internet.
//   2. A users.yml left with users but no admin (a hand edit) did the same.
//   3. A users.yml that failed to read or parse at start was read as EMPTY:
//        } catch { /* file not yet created */ }
//      which reopened setup, and the bootstrap's save() then wrote a file
//      holding only the new admin over it — wiping every user.
//
// Setup is now open only while users.yml does not exist at all (ENOENT), and
// only to someone holding the one-time setup token the Bastion prints to its
// log; a users.yml that cannot be read is a startup error naming the file.
// Driven through the real wiring (createBastionApp) and the real SimpleProvider.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import type { Config } from "../../bastion/src/config";
import { SimpleProvider } from "../../bastion/src/auth/simple";
import { makeConfig, makeDataDir, parseUsersYaml, startBastion, usersYaml } from "./_bastion-harness";

/** The token from the line the Bastion logs when setup is open. */
function setupTokenFromLogs(logs: string[]): string | null {
  for (const line of logs) {
    const m = /\/app\/setup\?token=([A-Za-z0-9_-]+)/.exec(line);
    if (m) return m[1];
  }
  return null;
}

test("the last admin cannot be deleted, so setup never reopens", async () => {
  const b = await startBastion({ users: { root: { password: "root-password", admin: true }, bob: { password: "bob-password", admin: false } } });
  try {
    const root = await b.login("root", "root-password");

    const del = await b.request("DELETE", "/admin/users/root", { cookie: root, body: {} });
    expect(del.status).toBe(400);
    expect((del.body as { error: string }).error).toContain('"root"'); // the refusal names the admin

    expect(parseUsersYaml(await fs.readFile(b.usersFile, "utf8")).root?.admin).toBe(true);
    expect((await b.request("GET", "/setup/state")).body).toMatchObject({ needsBootstrap: false });
    const takeover = await b.request("POST", "/setup", { body: { password: "attacker-password" } });
    expect(takeover.status).not.toBe(200);
    expect(Object.keys(parseUsersYaml(await fs.readFile(b.usersFile, "utf8"))).sort()).toEqual(["bob", "root"]);
  } finally {
    await b.close();
  }
});

test("the last admin cannot be demoted, and the refusal names them", async () => {
  const b = await startBastion({ users: { root: { password: "root-password", admin: true } } });
  try {
    const root = await b.login("root", "root-password");
    const demote = await b.request("PATCH", "/admin/users/root", { cookie: root, body: { isAdmin: false } });
    expect(demote.status).toBe(400);
    expect((demote.body as { error: string }).error).toContain('"root"');
    expect(parseUsersYaml(await fs.readFile(b.usersFile, "utf8")).root?.admin).toBe(true);
  } finally {
    await b.close();
  }
});

test("a users.yml with no admin left does not reopen setup — and is never overwritten", async () => {
  const b = await startBastion({ users: { bob: { password: "bob-password", admin: false } } });
  try {
    const before = await fs.readFile(b.usersFile, "utf8");
    expect((await b.request("GET", "/setup/state")).body).toMatchObject({ needsBootstrap: false });
    const takeover = await b.request("POST", "/setup", { body: { password: "attacker-password" } });
    expect(takeover.status).toBe(409);
    expect(takeover.setCookie.some((c) => c.startsWith("bos_session=") && !c.startsWith("bos_session=;"))).toBe(false);
    expect(await fs.readFile(b.usersFile, "utf8")).toBe(before);
    expect(setupTokenFromLogs(b.logs)).toBeNull();
  } finally {
    await b.close();
  }
});

for (const [name, content] of [
  ["not YAML", "users: [unclosed\n  - {"],
  ["not a users file", "just a string\n"],
  ["an entry without a password hash", "users:\n  alice:\n    admin: true\n"],
] as const) {
  test(`a users.yml that is ${name} is a startup error naming the file, and is left as it was`, async () => {
    const dataDir = await makeDataDir("users-damaged");
    try {
      const cfg: Config = makeConfig(dataDir);
      await fs.writeFile(`${dataDir}/users.yml`, content);
      expect(() => new SimpleProvider(cfg)).toThrow(`${dataDir}/users.yml`);
      expect(await fs.readFile(`${dataDir}/users.yml`, "utf8")).toBe(content);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
}

test("a users.yml that cannot be read is a startup error naming the file", async () => {
  test.skip(process.getuid?.() === 0, "root reads a mode-000 file");
  const dataDir = await makeDataDir("users-unreadable");
  try {
    await fs.writeFile(`${dataDir}/users.yml`, usersYaml({ root: { password: "root-password", admin: true } }));
    await fs.chmod(`${dataDir}/users.yml`, 0o000);
    expect(() => new SimpleProvider(makeConfig(dataDir))).toThrow(`${dataDir}/users.yml`);
  } finally {
    await fs.chmod(`${dataDir}/users.yml`, 0o600);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a fresh deployment's setup needs the token from the Bastion's log, and works once", async () => {
  const b = await startBastion(); // no users.yml at all
  try {
    expect((await b.request("GET", "/setup/state")).body).toMatchObject({ needsBootstrap: true, authProvider: "simple" });

    const noToken = await b.request("POST", "/setup", { body: { password: "a-good-password" } });
    expect(noToken.status).toBe(403);
    const wrongToken = await b.request("POST", "/setup", { body: { password: "a-good-password", token: "guessed" } });
    expect(wrongToken.status).toBe(403);
    await expect(fs.access(b.usersFile)).rejects.toThrow(); // nothing written by a refused attempt

    const token = setupTokenFromLogs(b.logs);
    expect(token).not.toBeNull();
    expect(token!.length).toBeGreaterThanOrEqual(32);

    const ok = await b.request("POST", "/setup", { body: { password: "a-good-password", token } });
    expect(ok.status).toBe(200);
    expect(parseUsersYaml(await fs.readFile(b.usersFile, "utf8"))).toEqual({ admin: expect.objectContaining({ admin: true }) });

    // Once users.yml exists, setup is closed — the token is spent.
    const again = await b.request("POST", "/setup", { body: { password: "another-password", token } });
    expect(again.status).toBe(409);
    expect((await b.request("GET", "/setup/state")).body).toMatchObject({ needsBootstrap: false });
  } finally {
    await b.close();
  }
});

test("bootstrap never overwrites a users.yml that appeared after the check", async () => {
  const dataDir = await makeDataDir("users-race");
  const provider = new SimpleProvider(makeConfig(dataDir));
  try {
    expect(await provider.needsBootstrap()).toBe(true);
    const appeared = usersYaml({ alice: { password: "alice-password", admin: true } });
    await fs.writeFile(`${dataDir}/users.yml`, appeared);
    await expect(provider.bootstrapAdmin("admin", "a-good-password")).rejects.toThrow(/already exists/);
    expect(await fs.readFile(`${dataDir}/users.yml`, "utf8")).toBe(appeared);
  } finally {
    await provider.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
