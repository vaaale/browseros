// Reproduction (security, S5): any routed service secret gave access to the
// user's whole BOS.
//
//   npm run test:unit -- tests/bastion/proxy-secret-scope.test.ts
//
// A service secret is a narrow credential — a WebDAV mount's token, a GitLab
// webhook's echoed secret. The Bastion resolved which user it belonged to and
// then forwarded the request to ANY path in that user's container
// (bastion/src/proxy.ts, routeHeadlessCredential / routeWebhookSecret /
// handleUpgrade), and BOS checked the scope only on /api/secrets. So the
// WebDAV password saved on a laptop, or a GitLab project's webhook token,
// could
//
//   curl -u x:<webdav-secret> 'https://bos.example/api/fs?op=list&path=/'
//   curl -H 'X-Gitlab-Token: <token>' -X POST 'https://bos.example/__supervisor/promote' …
//
// read and write every file, run the assistant, promote code.
//
// The contract (bastion/src/gateway-contract.cjs, secretMayReach — the one
// declaration, which the container's front door enforces too,
// tests/supervisor/front-door.test.mjs): a request routed by a service's secret
// reaches only that service's own surface —
//   - an item service's secret: /__supervisor/services/<service>/… (its own HTTP
//     and WebSocket traffic, which the service verifies itself);
//   - a webhook provider's secret: its one receiver route.
// Anything else is 403 and never reaches the container. The path is judged as
// the container resolves it (dot segments, encoded or not), and that resolved
// path is what is forwarded.

import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { startGateway, makeConfig, basicAuth, request, upgrade, type Gateway } from "./_gateway";
import type { Config } from "../../bastion/src/config";

const sha256 = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");

const WEBDAV = "webdav-vfs-mount";
const WEBDAV_SECRET = "alice-webdav-secret-value";
const GITLAB_TOKEN = "alice-gitlab-webhook-token";

async function withAlice(fn: (gw: Gateway, cfg: Config) => Promise<void>): Promise<void> {
  const root = path.join(os.tmpdir(), `bos-secret-scope-${randomBytes(6).toString("hex")}`);
  const file = path.join(root, "alice", "data", "system", "credentials-index.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const createdAt = new Date().toISOString();
  await fs.writeFile(file, JSON.stringify({
    version: 1,
    entries: {
      [sha256(WEBDAV_SECRET)]: { service: WEBDAV, createdAt },
      [sha256(GITLAB_TOKEN)]: { service: "gitlab-webhook", createdAt },
    },
  }));
  const cfg = makeConfig({ volumeBase: root });
  const gw = await startGateway(cfg, ["alice"]);
  try {
    await fn(gw, cfg);
  } finally {
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("an item service's secret cannot reach BOS's API", async () => {
  await withAlice(async (gw) => {
    const res = await request(gw, { path: "/api/fs?op=list&path=/", headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(res.status).toBe(403);
    expect(gw.seen).toHaveLength(0);
  });
});

test("an item service's secret cannot reach the Supervisor's control surface", async () => {
  await withAlice(async (gw) => {
    const res = await request(gw, { method: "POST", path: "/__supervisor/promote", headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(res.status).toBe(403);
    expect(gw.seen).toHaveLength(0);
  });
});

test("an item service's secret reaches its own service, routed and rewritten to Bearer", async () => {
  await withAlice(async (gw) => {
    const res = await request(gw, { method: "PROPFIND", path: `/__supervisor/services/${WEBDAV}/Documents/`, headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(res.status).toBe(200);
    expect(gw.seen).toHaveLength(1);
    expect(gw.seen[0].url).toBe(`/__supervisor/services/${WEBDAV}/Documents/`);
    expect(gw.seen[0].headers.authorization).toBe(`Bearer ${WEBDAV_SECRET}`);
    expect(gw.seen[0].headers["x-bos-auth-scope"]).toBe(`secret:${WEBDAV}`);
  });
});

test("an item service's secret cannot reach another service whose id merely starts with its own", async () => {
  await withAlice(async (gw) => {
    const res = await request(gw, { path: `/__supervisor/services/${WEBDAV}-admin/`, headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(res.status).toBe(403);
    expect(gw.seen).toHaveLength(0);
  });
});

test("dot segments cannot climb out of the service's surface, encoded or not", async () => {
  await withAlice(async (gw) => {
    for (const escape of [
      `/__supervisor/services/${WEBDAV}/../../api/fs?op=list&path=/`,
      `/__supervisor/services/${WEBDAV}/%2e%2e/%2e%2e/api/fs?op=list&path=/`,
      `/__supervisor/services/${WEBDAV}/%2E%2E/promote`,
    ]) {
      const res = await request(gw, { path: escape, headers: { authorization: basicAuth(WEBDAV_SECRET) } });
      expect(res.status, escape).toBe(403);
    }
    expect(gw.seen).toHaveLength(0);
  });
});

test("a webhook secret reaches its receiver and nothing else", async () => {
  await withAlice(async (gw) => {
    const delivered = await request(gw, { method: "POST", path: "/api/integrations/webhooks/gitlab/webhooks", headers: { "x-gitlab-token": GITLAB_TOKEN } });
    expect(delivered.status).toBe(200);
    expect(gw.seen.map((s) => s.url)).toEqual(["/api/integrations/webhooks/gitlab/webhooks"]);

    for (const elsewhere of ["/api/fs?op=list&path=/", "/__supervisor/promote", "/api/integrations/webhooks/telegram/bot"]) {
      const res = await request(gw, { method: "POST", path: elsewhere, headers: { "x-gitlab-token": GITLAB_TOKEN } });
      expect(res.status, elsewhere).toBe(403);
    }
    expect(gw.seen).toHaveLength(1);
  });
});

test("a service secret on a WebSocket upgrade reaches only its own service's socket", async () => {
  await withAlice(async (gw) => {
    const other = await upgrade(gw, { path: "/__supervisor/services/terminal/ws", headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(other).toContain("403");
    expect(gw.seen).toHaveLength(0);

    const own = await upgrade(gw, { path: `/__supervisor/services/${WEBDAV}/ws`, headers: { authorization: basicAuth(WEBDAV_SECRET) } });
    expect(own).toContain("101");
  });
});

test("what is forwarded is the path that was judged — dot segments resolved, not passed on", async () => {
  await withAlice(async (gw) => {
    const res = await request(gw, {
      method: "PROPFIND",
      path: `/__supervisor/services/${WEBDAV}/Trash/../Documents/?depth=1`,
      headers: { authorization: basicAuth(WEBDAV_SECRET) },
    });
    expect(res.status).toBe(200);
    expect(gw.seen.map((s) => s.url)).toEqual([`/__supervisor/services/${WEBDAV}/Documents/?depth=1`]);
  });
});
