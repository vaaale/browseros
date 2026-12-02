// A Bastion session is identity, never authority: deleting, demoting or
// re-passwording a user — or signing out — takes effect on the very next
// request.
//   npm run test:unit -- tests/bastion/session-authority.test.ts
//
// The session cookie was a JWT carrying the user's authority:
//
//   // sessions.ts
//   jwt.sign({ username: payload.username, isAdmin: payload.isAdmin }, cfg.jwtSecret, …)
//
// and everything trusted it as-is for eight hours — and for ever while the user
// stayed active, because the rolling refresh re-signed the SAME claims:
//
//   // proxy.ts
//   const refreshCookie = shouldRefreshSession(session) ? sessionSetCookie(session, cfg) : undefined;
//
//   // routers/admin.ts — requireAdmin
//   if (!session?.isAdmin) { res.status(403)…
//
// So a demoted admin kept the admin portal, a deleted user kept their BOS (and
// their next page started a fresh container for a user who no longer existed:
// getOrProvision never asked), a changed password ended nothing, and logout
// only asked the browser to forget a cookie that stayed valid. Cookies never
// had `Secure`, even behind https.
//
// Now every request re-reads the user from the one user store and the session
// itself lives on the server (data/sessions.json), so ending it is real.
// Driven through the real wiring (createBastionApp) with the real
// SimpleProvider; the proxy and the upgrade path through createBosProxy.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { createHmac } from "node:crypto";
import type { Request, Response } from "express";
import { createBosProxy } from "../../bastion/src/proxy";
import { getOrProvision, initLifecycle, stopHealthMonitor } from "../../bastion/src/lifecycle";
import { startBastion, usersYaml, makeDataDir, type Bastion, type FixtureUser } from "./_bastion-harness";

const USERS: Record<string, FixtureUser> = {
  root: { password: "root-password", admin: true },
  bob: { password: "bob-password", admin: true },
  carol: { password: "carol-password", admin: false },
};

let b: Bastion;
let clock: number;
let stopped: { username: string; reason: string }[];

test.beforeEach(async () => {
  clock = Date.now();
  stopped = [];
  b = await startBastion({
    users: USERS,
    now: () => clock,
    instances: { stop: async (username, reason) => { stopped.push({ username, reason }); } },
  });
});
test.afterEach(async () => {
  await b.close();
});

const me = (cookie: string) => b.request("GET", "/account/me", { cookie });

test("demoting an admin takes the admin portal away on their next request", async () => {
  const root = await b.login("root", "root-password");
  const bob = await b.login("bob", "bob-password");
  expect((await b.request("GET", "/admin/users", { cookie: bob })).status).toBe(200);

  expect((await b.request("PATCH", "/admin/users/bob", { cookie: root, body: { isAdmin: false } })).status).toBe(200);

  expect((await b.request("GET", "/admin/users", { cookie: bob })).status).toBe(403);
  expect((await me(bob)).body).toEqual({ username: "bob", isAdmin: false });
});

test("promoting a user gives them the admin portal without signing in again", async () => {
  const root = await b.login("root", "root-password");
  const carol = await b.login("carol", "carol-password");
  expect((await b.request("GET", "/admin/users", { cookie: carol })).status).toBe(403);
  expect((await b.request("PATCH", "/admin/users/carol", { cookie: root, body: { isAdmin: true } })).status).toBe(200);
  expect((await b.request("GET", "/admin/users", { cookie: carol })).status).toBe(200);
});

test("deleting a user ends their sessions at once and stops their instance", async () => {
  const root = await b.login("root", "root-password");
  const carol = await b.login("carol", "carol-password");

  expect((await b.request("DELETE", "/admin/users/carol", { cookie: root, body: {} })).status).toBe(200);

  expect((await me(carol)).status).toBe(401);
  expect(stopped).toEqual([{ username: "carol", reason: "user deleted by root" }]);
});

test("a user removed from users.yml by hand loses their session too", async () => {
  const carol = await b.login("carol", "carol-password");
  await fs.writeFile(b.usersFile, usersYaml({ root: USERS.root, bob: USERS.bob }));
  await expect.poll(async () => (await me(carol)).status).toBe(401);
});

test("an admin changing a user's password ends every session that user had", async () => {
  const root = await b.login("root", "root-password");
  const laptop = await b.login("carol", "carol-password");
  const phone = await b.login("carol", "carol-password");

  expect((await b.request("POST", "/admin/users/carol/password", { cookie: root, body: { password: "new-carol-password" } })).status).toBe(200);

  expect((await me(laptop)).status).toBe(401);
  expect((await me(phone)).status).toBe(401);
  expect((await me(root)).status).toBe(200);
});

test("changing your own password ends your other sessions and keeps you signed in here", async () => {
  const laptop = await b.login("carol", "carol-password");
  const phone = await b.login("carol", "carol-password");

  const r = await b.request("POST", "/account/password", { cookie: laptop, body: { newPassword: "new-carol-password" } });
  expect(r.status).toBe(200);
  const fresh = r.setCookie.find((c) => c.startsWith("bos_session=") && !c.startsWith("bos_session=;"))?.split(";")[0];
  expect(fresh).toBeTruthy();

  expect((await me(phone)).status).toBe(401);
  expect((await me(laptop)).status).toBe(401);
  expect((await me(fresh!)).status).toBe(200);
});

test("logout ends this session on the server, not just in the browser", async () => {
  const laptop = await b.login("carol", "carol-password");
  const phone = await b.login("carol", "carol-password");

  expect((await b.request("POST", "/logout", { cookie: laptop })).status).toBe(200);

  expect((await me(laptop)).status).toBe(401); // the same cookie value, replayed
  expect((await me(phone)).status).toBe(200); // other devices stay signed in
});

test("logout everywhere ends every session of the user", async () => {
  const laptop = await b.login("carol", "carol-password");
  const phone = await b.login("carol", "carol-password");

  expect((await b.request("POST", "/logout", { cookie: laptop, body: { everywhere: true } })).status).toBe(200);

  expect((await me(laptop)).status).toBe(401);
  expect((await me(phone)).status).toBe(401);
});

test("a session token from before server-side sessions is refused", async () => {
  // Exactly what the old code issued: HS256 over { username, isAdmin }, signed
  // with the deployment's JWT_SECRET.
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(clock / 1000);
  const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ username: "root", isAdmin: true, iat: now, exp: now + 3600 })}`;
  const legacy = `bos_session=${input}.${createHmac("sha256", b.cfg.jwtSecret).update(input).digest("base64url")}`;

  expect((await me(legacy)).status).toBe(401);
  expect((await b.request("GET", "/admin/users", { cookie: legacy })).status).toBe(403);
});

test("a session survives a Bastion restart", async () => {
  const carol = await b.login("carol", "carol-password");
  await b.close();
  b = await startBastion({ dataDir: b.dataDir, now: () => clock });
  expect((await me(carol)).body).toEqual({ username: "carol", isAdmin: false });
});

test("an active session rolls; an idle one ends after eight hours", async () => {
  const carol = await b.login("carol", "carol-password");
  const idle = await b.login("carol", "carol-password");

  clock += 5 * 3600_000; // past half the eight-hour window
  // A non-page request through the proxy: no instance is running, so it is
  // answered 503 by the Bastion itself — with the re-issued cookie.
  const r = await b.request("GET", "/api/anything", { cookie: carol, headers: { accept: "application/json" } });
  expect(r.status).toBe(503);
  const rolled = r.setCookie.find((c) => c.startsWith("bos_session="))?.split(";")[0];
  expect(rolled).toBeTruthy();

  clock += 4 * 3600_000; // nine hours after sign-in
  expect((await me(idle)).status).toBe(401);
  expect((await me(rolled!)).status).toBe(200);
});

test("cookies are HttpOnly and SameSite=Lax, and Secure when the Bastion is served over https", async () => {
  const set = async (headers?: Record<string, string>) => {
    const r = await b.request("POST", "/login", { body: { username: "carol", password: "carol-password" }, headers });
    return r.setCookie.find((c) => c.startsWith("bos_session="))!;
  };
  const plain = await set();
  expect(plain).toMatch(/; HttpOnly/i);
  expect(plain).toMatch(/; SameSite=Lax/i);
  expect(plain).not.toMatch(/; Secure/i); // plain-http local dev keeps working

  // Behind Traefik: TLS ends at the proxy, which says so in X-Forwarded-Proto.
  expect(await set({ "x-forwarded-proto": "https" })).toMatch(/; Secure/i);

  await b.close();
  b = await startBastion({ dataDir: b.dataDir, now: () => clock, cfg: { publicUrl: "https://bos.example.test" } });
  expect(await set()).toMatch(/; Secure/i);
});

// ── The proxy and the upgrade path ──────────────────────────────────────────

/** A request the proxy middleware sees, carrying a cookie pair `bos_session=…`. */
function proxyReq(cookie: string): Request {
  const [name, value] = cookie.split("=");
  return { headers: { accept: "application/json", cookie }, cookies: { [name]: value } } as unknown as Request;
}

function proxyRes(): { res: Response; status: () => number | undefined; done: Promise<void> } {
  let code: number | undefined;
  let finish: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  const res = {
    setHeader: () => res,
    status: (c: number) => { code = c; return res; },
    json: () => { finish(); return res; },
    end: () => { finish(); return res; },
    send: () => { finish(); return res; },
    clearCookie: () => res,
    redirect: () => { code = code ?? 302; finish(); return res; },
  } as unknown as Response;
  return { res, status: () => code, done };
}

test("the proxy asserts the admin role from the user store, not from the session", async () => {
  const root = await b.login("root", "root-password");
  const bob = await b.login("bob", "bob-password");
  const proxy = createBosProxy(b.cfg);

  const before = proxyReq(bob);
  const r1 = proxyRes();
  proxy(before, r1.res, () => {});
  await r1.done;
  expect(before.headers["x-bos-auth-role"]).toBe("admin");

  await b.request("PATCH", "/admin/users/bob", { cookie: root, body: { isAdmin: false } });

  const after = proxyReq(bob);
  const r2 = proxyRes();
  proxy(after, r2.res, () => {});
  await r2.done;
  expect(after.headers["x-bos-auth-scope"]).toBe("session");
  expect(after.headers["x-bos-auth-role"]).toBeUndefined();
});

test("a deleted user's cookie no longer reaches the proxy or opens a WebSocket", async () => {
  const root = await b.login("root", "root-password");
  const carol = await b.login("carol", "carol-password");
  await b.request("DELETE", "/admin/users/carol", { cookie: root, body: {} });
  const proxy = createBosProxy(b.cfg);

  const req = proxyReq(carol);
  const r = proxyRes();
  proxy(req, r.res, () => {});
  await r.done;
  expect(r.status()).toBe(401);
  expect(req.headers["x-bos-auth-scope"]).toBeUndefined();

  const written: string[] = [];
  let closed: () => void;
  const socketClosed = new Promise<void>((resolve) => { closed = resolve; });
  const socket = {
    writable: true,
    write: (c: string) => { written.push(c); return true; },
    end: (c?: string) => { if (c) written.push(c); closed(); },
    destroy: () => closed(),
  } as unknown as net.Socket;
  const server = new http.Server();
  proxy.upgrade(server);
  server.emit("upgrade", { headers: { cookie: carol }, url: "/ws", method: "GET" }, socket, Buffer.alloc(0));
  await socketClosed;
  expect(written.join("").split("\r\n")[0]).toContain("401");
});

// ── Starting an instance ────────────────────────────────────────────────────

test("an admin cannot start or re-provision an instance for a user who does not exist", async () => {
  const root = await b.login("root", "root-password");
  const start = await b.request("POST", "/admin/instances/ghost/start", { cookie: root });
  expect(start.status).toBe(404);
  expect((start.body as { error: string }).error).toContain('"ghost"');
  const reprovision = await b.request("POST", "/admin/instances/ghost/reprovision", { cookie: root, body: { operation: "full" } });
  expect(reprovision.status).toBe(404);
});

test("lifecycle never provisions a user who does not exist", async () => {
  // The one choke point every path that starts an instance goes through —
  // the proxy's page requests (by session or by secret) and the admin's start.
  const dataDir = await makeDataDir("lifecycle-ghost");
  try {
    initLifecycle({ ...b.cfg, dataDir }, b.provider);
    await expect(getOrProvision("ghost", { ...b.cfg, dataDir })).rejects.toThrow('"ghost"');
  } finally {
    stopHealthMonitor();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
