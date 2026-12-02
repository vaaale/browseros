// Reproduction (security): a user could receive another user's webhook and
// headless requests — secrets included — by linking their routing index to the
// other user's.
//
//   npm run test:unit -- tests/bastion/credential-routing-no-follow.test.ts
//
// bastion/src/credential-routing.ts read each user's
// `<user>/data/system/credentials-index.json` with fs.readFile — as root, and
// following links. A user's data/ is the user's: BOS, its agent and
// run_command can replace any file or directory in it with a symlink, which
// the Bastion then resolves in ITS filesystem, where every other user's data/
// sits beside it under /user-data. From Alice's container:
//
//   ln -sf /user-data/bob/data/system/credentials-index.json \
//          /app/data/system/credentials-index.json
//
// and the Bastion read Bob's index as Alice's: Bob's Telegram/GitLab
// deliveries and his WebDAV client's requests — the secret in the header —
// were routed into Alice's container.
//
// The contract: below the users' root, no component of the path to a user's
// index — their directory, data/, system/, the file — is followed if it is a
// link; such an index routes nothing. (Here the link points outside the users'
// root, which makes the outcome independent of directory order; it is the
// same read either way.)

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { resolveCredential } from "../../bastion/src/credential-routing";

const sha256 = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");
const SECRET = "bobs-webhook-secret";

async function setup(): Promise<{ base: string; root: string; target: string; cleanup: () => Promise<void> }> {
  const base = path.join(os.tmpdir(), `bos-route-nofollow-${randomBytes(6).toString("hex")}`);
  const root = path.join(base, "user-data");
  // Somewhere else on the Bastion — standing in for another user's data/.
  const target = path.join(base, "elsewhere", "data", "system", "credentials-index.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify({ version: 1, entries: { [sha256(SECRET)]: { service: "telegram-webhook", createdAt: "x" } } }));
  await fs.mkdir(path.join(root, "alice", "data", "system"), { recursive: true });
  return { base, root, target, cleanup: () => fs.rm(base, { recursive: true, force: true }) };
}

test("a user's index that is a link to another index routes nothing", async () => {
  const { root, target, cleanup } = await setup();
  try {
    await fs.symlink(target, path.join(root, "alice", "data", "system", "credentials-index.json"));
    expect(await resolveCredential(SECRET, root)).toBeNull();
  } finally {
    await cleanup();
  }
});

test("a user's system/ directory that is a link routes nothing", async () => {
  const { root, target, cleanup } = await setup();
  try {
    await fs.rm(path.join(root, "alice", "data", "system"), { recursive: true });
    await fs.symlink(path.dirname(target), path.join(root, "alice", "data", "system"));
    expect(await resolveCredential(SECRET, root)).toBeNull();
  } finally {
    await cleanup();
  }
});

test("a user's data/ directory that is a link routes nothing", async () => {
  const { root, target, cleanup } = await setup();
  try {
    await fs.rm(path.join(root, "alice", "data"), { recursive: true });
    await fs.symlink(path.dirname(path.dirname(target)), path.join(root, "alice", "data"));
    expect(await resolveCredential(SECRET, root)).toBeNull();
  } finally {
    await cleanup();
  }
});

test("a user's own, real index still routes", async () => {
  const { root, cleanup } = await setup();
  try {
    await fs.writeFile(
      path.join(root, "alice", "data", "system", "credentials-index.json"),
      JSON.stringify({ version: 1, entries: { [sha256(SECRET)]: { service: "telegram-webhook", createdAt: "x" } } }),
    );
    expect(await resolveCredential(SECRET, root)).toEqual({ username: "alice", service: "telegram-webhook" });
  } finally {
    await cleanup();
  }
});
