// A real Bastion gateway in front of a loopback "container", for tests that
// must observe what actually reaches a user's container.
//
// The gateway is `createBastionApp` — the one wiring production serves
// (index.ts): Express, global cookie-parser, the Bastion's own routers, the
// catch-all BOS proxy last, and the proxy's upgrade listener on the HTTP
// server — so HTTP requests and WebSocket upgrades take the product's path.
// Sessions are real: minted by sessions.ts's startSession over the user
// directory the test names, never hand-signed. The container is a plain HTTP
// server on 127.0.0.1 that records every request and upgrade it receives; the
// Bastion is pointed at it through docker.ts's one container-origin seam, and
// the user's instance is put into "running" through lifecycle.ts's test seam
// (otherwise only a real Docker inspect gets it there).
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import type { Request, Response } from "express";
import { createBastionApp } from "../../bastion/src/app";
import { startSession } from "../../bastion/src/sessions";
import { _setContainerOriginForTests } from "../../bastion/src/docker";
import { _setInstanceStateForTests } from "../../bastion/src/lifecycle";
import type { AuthProvider, UserRecord } from "../../bastion/src/auth/index";
import type { Config } from "../../bastion/src/config";

export function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3000,
    jwtSecret: "test-jwt-secret",
    authProvider: "simple",
    bosImage: "browseros:latest",
    volumeBase: "/user-data",
    maxConcurrentInstances: 50,
    bosBaseRef: "main",
    bosRepoPath: "/bos-src",
    bosVolumeBaseHost: "/tmp/bos-volume-base-host",
    dataDir: "/tmp/bos-bastion-data",
    bosNet: "bos-net",
    keycloakIssuer: "",
    keycloakClientId: "",
    keycloakClientSecret: "",
    keycloakUsernameClaim: "preferred_username",
    keycloakAdminRole: "bos-admin",
    publicUrl: "http://localhost:3000",
    ...overrides,
  };
}

export function basicAuth(secret: string): string {
  return `Basic ${Buffer.from(`ignored-username:${secret}`, "utf8").toString("base64")}`;
}

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  upgrade: boolean;
}

export interface Gateway {
  port: number;
  /** The `bos_session` cookie value of a fresh, real session for `username`. */
  session: (username: string) => string;
  /** Everything the container received, in order. */
  seen: Seen[];
  close: () => Promise<void>;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A user directory naming exactly `users` (username → admin); the Bastion's
 *  other provider operations are not reached by these tests. */
function stubProvider(users: Record<string, boolean>): AuthProvider {
  const notHere = async (): Promise<never> => { throw new Error("not used by the gateway tests"); };
  return {
    getUser: async (username: string): Promise<UserRecord | null> =>
      Object.hasOwn(users, username) ? { username, isAdmin: users[username] } : null,
    authenticate: notHere,
    listUsers: notHere,
    createUser: notHere,
    deleteUser: notHere,
    updatePassword: notHere,
    setAdmin: notHere,
    needsBootstrap: async () => false,
    bootstrapAdmin: notHere,
  };
}

/** Start a gateway for `cfg` whose users in `running` have a live container;
 *  those in `admins` are admins. Every running user is a known user. */
export async function startGateway(cfg: Config, running: string[], admins: string[] = []): Promise<Gateway> {
  // The Bastion's own data (sessions.json) in a directory of this gateway's.
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bos-gateway-"));
  cfg = { ...cfg, dataDir };
  const seen: Seen[] = [];
  const container = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, upgrade: false });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("container");
    });
  });
  container.on("upgrade", (req: http.IncomingMessage, socket: net.Socket) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, upgrade: true });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  const containerPort = await listen(container);

  const restoreOrigin = _setContainerOriginForTests(() => `http://127.0.0.1:${containerPort}`);
  const restoreStates = running.map((u) => _setInstanceStateForTests(u, { status: "running", lastActive: Date.now() }));

  const users = Object.fromEntries([...running, ...admins].map((u) => [u, admins.includes(u)]));
  const { app, proxy } = await createBastionApp(cfg, stubProvider(users), {
    instances: { stop: async (username) => { throw new Error(`test did not expect ${username}'s instance to be stopped`); } },
  });
  const server = http.createServer(app);
  proxy.upgrade(server);
  const port = await listen(server);

  const session = (username: string): string => {
    let value = "";
    const res = { cookie: (_name: string, v: string) => { value = v; return res; } } as unknown as Response;
    startSession({ headers: {}, socket: {} } as unknown as Request, res, username);
    return value;
  };

  return {
    port,
    session,
    seen,
    close: async () => {
      await closeServer(server);
      await closeServer(container);
      for (const restore of restoreStates) restore();
      restoreOrigin();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** One HTTP request to the gateway. */
export function request(
  gw: Gateway,
  opts: { method?: string; path: string; headers?: Record<string, string> },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: gw.port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** One WebSocket upgrade to the gateway; resolves with the status line the
 *  client got back (101 when it reached the container). */
export function upgrade(gw: Gateway, opts: { path: string; headers?: Record<string, string> }): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(gw.port, "127.0.0.1", () => {
      const lines = [
        `GET ${opts.path} HTTP/1.1`,
        `Host: 127.0.0.1:${gw.port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        ...Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    let got = "";
    socket.setEncoding("utf8");
    socket.on("data", (c: string) => {
      got += c;
      if (got.includes("\r\n")) {
        socket.destroy();
        resolve(got.split("\r\n")[0]);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(got.split("\r\n")[0] ?? ""));
  });
}
