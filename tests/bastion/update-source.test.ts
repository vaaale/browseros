// The account page shows the source "Pull / Update Source" will really use —
// one rule, read by the page and by the update alike.
//
//   npm run test:unit -- tests/bastion/update-source.test.ts
//
// Reported: after "Pull / Update Source" on the bastion, Settings →
// Repositories → Pull on the BOS source still pulled a batch of new commits.
// The instance's update was pinned to `bos-default` — the server's deployment
// checkout (/bos-src), which only moves when the deployment is redeployed —
// while the in-app Pull fetches the user's own `origin` (GitLab).
//
// It got pinned because "which remote does the update use" had two answers.
// provision.ts (what the update DOES), with no preference saved:
//
//   const preferred = registered.find((r) => r.name === "origin") ?? registered[0];
//   if (preferred) return { remote: preferred.name, branch: … };
//
// account.ts (what the page SHOWS), with no preference saved:
//
//   res.json({ remote: BOS_DEFAULT_REMOTE, branch: cfg.bosBaseRef });
//
// so the page showed `bos-default` selected while the update used GitLab, and
// "Save configuration" wrote the shown value down — pinning the instance to the
// deployment checkout. Nothing could un-pin it: a saved preference could only
// be replaced by another one. And a damaged preference or remotes file read as
// the default (`catch {}`), on both sides.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { createAccountRouter } from "../../bastion/src/routers/account";
import { useSessions, type TestSessions } from "./_sessions";
import { resolveUpdateSource } from "../../bastion/src/update-source";
import type { Config } from "../../bastion/src/config";
import type { UserAdmin } from "../../bastion/src/user-admin";

// The bastion's own cookie-parser (a bastion dependency, not BOS's), mounted
// globally as bastion/src/index.ts mounts it — sessions.authenticate reads req.cookies.
const cookieParser = createRequire(path.join(__dirname, "..", "..", "bastion", "package.json"))("cookie-parser") as () => express.RequestHandler;

const USER = "alice";
let volumeBase: string;
let base: string;
let cookie: string;
let close: () => Promise<void>;
let sessions: TestSessions;

const dataDir = () => path.join(volumeBase, USER, "data");
const remotesFile = () => path.join(dataDir(), "config", "git-remotes.json");
const preferenceFile = () => path.join(dataDir(), "bos-update-source.json");

async function writeRemotes(content: string): Promise<void> {
  await fs.mkdir(path.dirname(remotesFile()), { recursive: true });
  await fs.writeFile(remotesFile(), content);
}
const ORIGIN = JSON.stringify([
  { name: "origin", url: "https://example.test/bos.git", provider: "gitlab", filesystem: "user-apps", defaultBranch: "main" },
  { name: "origin", url: "https://example.test/browseros.git", provider: "gitlab", filesystem: "bos-src", defaultBranch: "claude" },
]);

test.beforeEach(async () => {
  volumeBase = path.join(os.tmpdir(), `bos-update-source-${randomBytes(6).toString("hex")}`);
  await fs.mkdir(dataDir(), { recursive: true });
  // The container's account is the suite's own: the saved choice is written
  // as that account's file (user-data-no-follow.test.ts), and a non-root suite
  // can only hand a file to itself.
  const cfg = {
    volumeBase, jwtSecret: "test-secret", bosBaseRef: "release", bosRepoPath: "/bos-src",
    containerUid: process.getuid?.(), containerGid: process.getgid?.(),
  } as Config;
  const app = express();
  app.use(cookieParser()); // as bastion/src/index.ts mounts it, globally
  app.use("/account", createAccountRouter(cfg, {} as UserAdmin));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sessions = await useSessions(cfg, { [USER]: false });
  cookie = `bos_session=${sessions.tokenFor(USER)}`;
  close = () => new Promise((r) => server.close(() => r()));
});
test.afterEach(async () => {
  await close();
  await sessions.cleanup();
  await fs.rm(volumeBase, { recursive: true, force: true });
});

const get = (p: string) => fetch(`${base}${p}`, { headers: { cookie } });
const post = (p: string, body: unknown) =>
  fetch(`${base}${p}`, { method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("with nothing saved, the page shows the registered source remote — what the update uses", async () => {
  await writeRemotes(ORIGIN);
  const res = await get("/account/update-source-config");
  expect(res.status).toBe(200);
  const shown = await res.json();
  expect(shown).toEqual({ remote: "origin", branch: "claude", explicit: false });
  expect(shown).toEqual(resolveUpdateSource(dataDir(), "release"));
});

test("with no remote registered either, both say the deployment checkout", async () => {
  expect(await (await get("/account/update-source-config")).json()).toEqual({ remote: "bos-default", branch: "release", explicit: false });
});

test("a saved choice is shown as a choice, and can be cleared back to automatic", async () => {
  await writeRemotes(ORIGIN);
  expect((await post("/account/update-source-config", { remote: "bos-default", branch: "claude" })).status).toBe(200);
  expect(await (await get("/account/update-source-config")).json()).toEqual({ remote: "bos-default", branch: "claude", branchOverride: "claude", explicit: true });

  expect((await post("/account/update-source-config", { remote: null })).status).toBe(200);
  await expect(fs.access(preferenceFile())).rejects.toThrow();
  expect(await (await get("/account/update-source-config")).json()).toEqual({ remote: "origin", branch: "claude", explicit: false });
});

test("a saved remote without a branch override follows its configured default branch", async () => {
  await writeRemotes(ORIGIN);
  expect((await post("/account/update-source-config", { remote: "origin" })).status).toBe(200);
  expect(await (await get("/account/update-source-config")).json()).toEqual({ remote: "origin", branch: "claude", explicit: true });
});

test("a custom remote without a configured branch follows the checked-out branch, not the deployment branch", async () => {
  await writeRemotes(JSON.stringify([{ name: "origin", url: "https://example.test/browseros.git", filesystem: "bos-src" }]));
  expect(await (await get("/account/update-source-config")).json()).toEqual({ remote: "origin", branch: null, explicit: false });
});

test("a damaged preference is an error naming the file, not the default", async () => {
  await fs.writeFile(preferenceFile(), "{ not json");
  const res = await get("/account/update-source-config");
  expect(res.status).toBe(500);
  expect((await res.json()).error).toMatch(/bos-update-source\.json/);
  expect(() => resolveUpdateSource(dataDir(), "release")).toThrow(/bos-update-source\.json/);
});

test("a damaged remotes file is an error naming the file, not an empty list", async () => {
  await writeRemotes("[ not json");
  const res = await get("/account/git-remotes");
  expect(res.status).toBe(500);
  expect((await res.json()).error).toMatch(/git-remotes\.json/);
});
