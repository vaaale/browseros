// A real Bastion over loopback HTTP, for the sign-in, session and setup tests.
//
// It serves `createBastionApp` — the one wiring production serves (index.ts)
// — backed by the REAL SimpleProvider reading a users.yml in a temp data dir.
// Sessions come from `POST /login`, never from a hand-signed token, so what a
// test holds is exactly what a browser would hold. Nothing here reaches
// Docker: tests only call the Bastion's own routes (/login, /logout, /setup,
// /admin/users…, /account/me), never the catch-all proxy with a page request,
// which is what would start a container; stopping one is a fake the test
// passes in (`instances`).

import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { Config } from "../../bastion/src/config";
import type { AuthProvider } from "../../bastion/src/auth/index";
import { SimpleProvider } from "../../bastion/src/auth/simple";
import { createBastionApp } from "../../bastion/src/app";
import { initAuditLog } from "../../bastion/src/audit-log";
import { initLifecycle, stopHealthMonitor } from "../../bastion/src/lifecycle";

// bcryptjs and js-yaml are the Bastion's dependencies, not BOS's.
const bastionRequire = createRequire(path.join(__dirname, "..", "..", "bastion", "package.json"));
const bcrypt = bastionRequire("bcryptjs") as { hashSync: (pw: string, cost: number) => string };
const yaml = bastionRequire("js-yaml") as { dump: (v: unknown) => string; load: (s: string) => unknown };

export interface FixtureUser { password: string; admin: boolean }

export type ClosableProvider = AuthProvider & { close?: () => Promise<void> };

/** users.yml content for the given users, hashed at bcrypt's minimum cost so
 *  a login costs milliseconds (the Bastion's own writes use cost 12). */
export function usersYaml(users: Record<string, FixtureUser>): string {
  const out: Record<string, { passwordHash: string; admin: boolean }> = {};
  for (const [name, u] of Object.entries(users)) out[name] = { passwordHash: bcrypt.hashSync(u.password, 4), admin: u.admin };
  return yaml.dump({ users: out });
}

export function parseUsersYaml(raw: string): Record<string, { admin: boolean }> {
  return ((yaml.load(raw) as { users?: Record<string, { admin: boolean }> } | null)?.users) ?? {};
}

export async function makeDataDir(prefix: string): Promise<string> {
  const dir = path.join(os.tmpdir(), `bos-${prefix}-${randomBytes(6).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export function makeConfig(dataDir: string, overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    jwtSecret: "test-jwt-secret",
    authProvider: "simple",
    bosImage: "browseros:latest",
    volumeBase: path.join(dataDir, "user-data"),
    maxConcurrentInstances: 0,
    bosBaseRef: "main",
    bosRepoPath: path.join(dataDir, "no-bos-src"),
    bosVolumeBaseHost: path.join(dataDir, "user-data"),
    dataDir,
    bosNet: "bos-net-test",
    keycloakIssuer: "",
    keycloakClientId: "",
    keycloakClientSecret: "",
    keycloakUsernameClaim: "preferred_username",
    keycloakAdminRole: "bos-admin",
    publicUrl: "http://localhost:3000",
    ...overrides,
  };
}

export interface Reply { status: number; body: unknown; setCookie: string[]; location: string | null }

export interface Bastion {
  cfg: Config;
  provider: AuthProvider;
  dataDir: string;
  usersFile: string;
  /** Every line the Bastion wrote with console.log while it ran. */
  logs: string[];
  request: (method: string, p: string, opts?: { cookie?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Reply>;
  /** POST /login and return the `bos_session=<value>` pair it set. */
  login: (username: string, password: string, headers?: Record<string, string>) => Promise<string>;
  close: () => Promise<void>;
}

/** The `name=value` pair of the session cookie in a Set-Cookie list, or null. */
export function sessionPair(setCookie: string[]): string | null {
  const c = setCookie.find((h) => h.startsWith("bos_session=") && !h.startsWith("bos_session=;"));
  return c ? c.split(";")[0] : null;
}

/** Start a Bastion over the given data dir. `users` (when given) is written
 *  as users.yml first; omit it for a fresh deployment with no users file. */
export async function startBastion(opts: {
  dataDir?: string;
  users?: Record<string, FixtureUser>;
  cfg?: Partial<Config>;
  /** Defaults to the real SimpleProvider over the data dir. */
  provider?: (cfg: Config) => ClosableProvider;
  /** The sessions' clock (ms). */
  now?: () => number;
  /** Stands in for stopping a user's container (lifecycle's stopInstance). */
  instances?: { stop: (username: string, reason: string) => Promise<void> };
} = {}): Promise<Bastion> {
  const dataDir = opts.dataDir ?? await makeDataDir("bastion");
  const usersFile = path.join(dataDir, "users.yml");
  if (opts.users) await fs.writeFile(usersFile, usersYaml(opts.users));
  const cfg = makeConfig(dataDir, opts.cfg);

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };

  let provider: ClosableProvider;
  let server: http.Server;
  try {
    initAuditLog(cfg);
    provider = opts.provider ? opts.provider(cfg) : new SimpleProvider(cfg);
    // As index.ts does: lifecycle learns who exists from the same provider.
    initLifecycle(cfg, provider);
    const { app } = await createBastionApp(cfg, provider, {
      now: opts.now,
      instances: opts.instances ?? { stop: async (username) => { throw new Error(`test did not expect ${username}'s instance to be stopped`); } },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  } catch (err) {
    console.log = originalLog;
    throw err;
  }
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const request: Bastion["request"] = async (method, p, ro = {}) => {
    const headers: Record<string, string> = { ...(ro.headers ?? {}) };
    if (ro.cookie) headers.cookie = ro.cookie;
    if (ro.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${base}${p}`, {
      method,
      headers,
      body: ro.body === undefined ? undefined : JSON.stringify(ro.body),
      redirect: "manual",
    });
    const text = await res.text();
    let body: unknown = text;
    if ((res.headers.get("content-type") ?? "").includes("application/json")) body = JSON.parse(text);
    return { status: res.status, body, setCookie: res.headers.getSetCookie(), location: res.headers.get("location") };
  };

  return {
    cfg,
    provider,
    dataDir,
    usersFile,
    logs,
    request,
    login: async (username, password, headers) => {
      const r = await request("POST", "/login", { body: { username, password }, headers });
      const pair = sessionPair(r.setCookie);
      if (r.status !== 200 || !pair) throw new Error(`login as ${username} failed: ${r.status} ${JSON.stringify(r.body)}`);
      return pair;
    },
    close: async () => {
      console.log = originalLog;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      stopHealthMonitor();
      await provider.close?.();
    },
  };
}
