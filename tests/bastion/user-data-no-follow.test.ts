// The Bastion runs as root. Whatever it reads or writes in a user's data/ —
// which the user owns and BOS (and every agent it runs) can rewrite at will —
// must never follow a link the user planted, and what it writes there must
// belong to the container's account, not to root.
//
//   npm run test:unit -- tests/bastion/user-data-no-follow.test.ts
//
// Reproductions, all against the code as it was:
//
// 1. The token refresh (bastion/src/secrets-reader.ts setEncrypted, reached
//    from reprovisionUpdateSrc while the container is still running) wrote
//
//      fs.writeFileSync(`${file}.tmp`, …); fs.renameSync(tmp, file); fs.chmodSync(file, 0o600);
//
//    as root: secrets.json came out root-owned and 0600, so BOS could no
//    longer read its own secrets (Q7) — and `secrets.json.tmp`, a fixed name
//    in a directory the user owns, was followed if it was a symlink: root
//    wrote the store over any file the link named.
// 2. loadKey/loadDisk read `.integrations-key` and `integrations/secrets.json`
//    with a plain readFileSync. Link them to another user's — every user's
//    data lives side by side under /user-data — and the Bastion decrypted
//    THAT user's git token and handed it to git for a remote of the linker's
//    choosing.
// 3. loadDisk read a damaged secrets.json as "no store" (`catch { return null }`),
//    so the update said "No credential found" — and the refresh wrote its one
//    entry over every credential the user had.
// 4. saveUpdateSource (POST /account/update-source-config) wrote
//    `bos-update-source.json.<pid>.tmp` as root through any link at that name,
//    and readSourceRemotes followed a linked `config/` into another user's
//    git-remotes.json (shown back by GET /account/git-remotes).
//
// Ownership is proved with a supplementary group of the user running the
// suite: a non-root process may chown its own file to any group it is in, so
// "the file has the container's gid" distinguishes a write that set the owner
// from one that did not, without root.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createCipheriv, randomBytes } from "node:crypto";
import { refreshOAuthToken, resolveRemoteToken } from "../../bastion/src/secrets-reader";
import { readSourceRemotes, saveUpdateSource } from "../../bastion/src/update-source";

let root: string;
let alice: string; // alice's data/
let bob: string; // bob's data/
let victim: string; // a file root must never write (stands in for /etc/passwd)

const uid = process.getuid?.() ?? 0;
const otherGid = (process.getgroups?.() ?? []).find((g) => g !== process.getgid?.());
const owner = () => ({ uid, gid: otherGid as number });

function seal(plaintext: string, key: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return { iv: iv.toString("base64url"), ciphertext: enc.toString("base64url"), tag: c.getAuthTag().toString("base64url") };
}

/** A BOS secrets store in `data`, holding `entries` (store key → value). */
async function writeStore(data: string, entries: Record<string, unknown>): Promise<Buffer> {
  const key = randomBytes(32);
  await fs.mkdir(path.join(data, "integrations"), { recursive: true });
  await fs.writeFile(path.join(data, ".integrations-key"), key, { mode: 0o600 });
  const sealed = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, seal(JSON.stringify(v), key)]));
  await fs.writeFile(path.join(data, "integrations", "secrets.json"), JSON.stringify({ version: 1, entries: sealed }), { mode: 0o600 });
  return key;
}

/** A GitLab token endpoint on loopback that rotates both tokens. */
async function tokenServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

async function aliceWithExpiringGitlabToken(instanceUrl: string): Promise<void> {
  await writeStore(alice, {
    "git_remote:oauth:gitlab": { access_token: "old-access", refresh_token: "old-refresh", expires_at: Date.now() - 1000 },
    "git_remote_oauth:gitlab:client": { clientId: "id", clientSecret: "secret", instanceUrl },
    "git_remote:token:other": { token: "an-unrelated-credential" },
  });
}

test.beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "bos-user-data-"));
  alice = path.join(root, "user-data", "alice", "data");
  bob = path.join(root, "user-data", "bob", "data");
  victim = path.join(root, "victim");
  await fs.mkdir(alice, { recursive: true });
  await fs.mkdir(bob, { recursive: true });
  await fs.writeFile(victim, "root:x:0:0\n");
});
test.afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test.describe("the token refresh's write", () => {
  test("secrets.json stays the container account's, 0600, and every other credential survives", async () => {
    test.skip(otherGid === undefined, "the suite's user is in no supplementary group to prove a chown with");
    const server = await tokenServer();
    try {
      await aliceWithExpiringGitlabToken(server.url);
      const result = await refreshOAuthToken(alice, "gitlab", owner());
      expect(result).toMatchObject({ ok: true, accessToken: "new-access" });

      const file = path.join(alice, "integrations", "secrets.json");
      const st = await fs.stat(file);
      expect(st.gid, "secrets.json must belong to the container's account, not root's").toBe(otherGid);
      expect(st.uid).toBe(uid);
      expect(st.mode & 0o777).toBe(0o600);
      expect(resolveRemoteToken(alice, "x", "oauth", "gitlab")?.token).toBe("new-access");
      expect(resolveRemoteToken(alice, "other", "token")?.token).toBe("an-unrelated-credential");
      expect((await fs.readdir(path.join(alice, "integrations"))).sort()).toEqual(["secrets.json"]);
    } finally {
      await server.close();
    }
  });

  test("a link planted at the temp file's name is not written through", async () => {
    test.skip(otherGid === undefined, "the suite's user is in no supplementary group to prove a chown with");
    const server = await tokenServer();
    try {
      await aliceWithExpiringGitlabToken(server.url);
      await fs.symlink(victim, path.join(alice, "integrations", "secrets.json.tmp"));

      const result = await refreshOAuthToken(alice, "gitlab", owner());

      expect(await fs.readFile(victim, "utf8"), "root wrote through the user's link").toBe("root:x:0:0\n");
      expect(result.ok).toBe(true);
    } finally {
      await server.close();
    }
  });
});

test.describe("reading a user's credentials", () => {
  test("a store linked into another user's data is refused, never decrypted", async () => {
    await writeStore(bob, { "git_remote:token:origin": { token: "bobs-token" } });
    await fs.symlink(path.join(bob, ".integrations-key"), path.join(alice, ".integrations-key"));
    await fs.symlink(path.join(bob, "integrations"), path.join(alice, "integrations"));

    expect(() => resolveRemoteToken(alice, "origin", "token")).toThrow(/symbolic link/);
  });

  test("a secrets.json that is itself a link is refused", async () => {
    await writeStore(bob, { "git_remote:token:origin": { token: "bobs-token" } });
    await fs.copyFile(path.join(bob, ".integrations-key"), path.join(alice, ".integrations-key"));
    await fs.mkdir(path.join(alice, "integrations"));
    await fs.symlink(path.join(bob, "integrations", "secrets.json"), path.join(alice, "integrations", "secrets.json"));

    expect(() => resolveRemoteToken(alice, "origin", "token")).toThrow(/symbolic link/);
  });

  test("a damaged secrets.json is an error naming it, not 'no credential'", async () => {
    await writeStore(alice, { "git_remote:token:origin": { token: "t" } });
    await fs.writeFile(path.join(alice, "integrations", "secrets.json"), "{ not json");

    expect(() => resolveRemoteToken(alice, "origin", "token")).toThrow(/secrets\.json/);
  });
});

test.describe("the update-source files", () => {
  test("saving the choice never writes through a link, and the file is the container account's", async () => {
    test.skip(otherGid === undefined, "the suite's user is in no supplementary group to prove a chown with");
    await fs.symlink(victim, path.join(alice, `bos-update-source.json.${process.pid}.tmp`));

    saveUpdateSource(alice, { remote: "origin", branch: "main" }, owner());

    expect(await fs.readFile(victim, "utf8"), "root wrote through the user's link").toBe("root:x:0:0\n");
    const file = path.join(alice, "bos-update-source.json");
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ remote: "origin", branch: "main" });
    expect((await fs.stat(file)).gid).toBe(otherGid);
  });

  test("the remotes list is not read through a link into another user's data", async () => {
    await fs.mkdir(path.join(bob, "config"), { recursive: true });
    await fs.writeFile(
      path.join(bob, "config", "git-remotes.json"),
      JSON.stringify([{ name: "origin", url: "https://oauth2:bobs-token@gitlab.example/bob/bos.git" }]),
    );
    await fs.symlink(path.join(bob, "config"), path.join(alice, "config"));

    expect(() => readSourceRemotes(alice)).toThrow(/symbolic link/);
  });
});
