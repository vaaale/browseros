// Reproduction (security, S1 — the defence-in-depth half, container side):
// behind the Bastion, a user container's port answered anyone who reached it.
//
//   node --test tests/supervisor/front-door.test.mjs
//
// BOS has no login of its own: behind the Bastion it treats a request with no
// claim header as a trusted local call (src/lib/secrets/auth-scope.ts,
// isLoopbackOnly) and its same-origin guard passes a request without
// Sec-Fetch-Site. All user containers shared the bos-net bridge, so from
// Alice's container
//
//   curl 'http://bos-bob:8090/api/fs?op=list&path=/'
//
// listed Bob's files — and writes, and /__supervisor/* (promote, branches),
// passed the same way. Network isolation now keeps other containers off the
// port (tests/bastion/user-network-isolation.test.ts); this is the wall behind
// it. The Supervisor owns the container's one public port, so it is the
// container's front door and the one place the TCP peer is known:
//
//  - behind the Bastion, a request that is not from loopback (the container's
//    own processes: BOS calling itself, worker-thread services, the image's
//    HEALTHCHECK) must carry the container's Bastion proof — the secret the
//    Bastion put in its env (BOS_BASTION_PROOF) and adds to everything it
//    forwards (x-bos-bastion-proof). Without it, or with another's: 403.
//  - loopback is recognised by the socket's peer address, never by a header.
//  - a container created without a proof (an older Bastion) admits only
//    loopback, saying why; the Bastion recreates it at its next start.
//  - the proof is never forwarded past the door.
//  - a BOS not behind the Bastion has no door to keep.
//
// The same gate covers WebSocket upgrades.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeSupervisorEnv } from "./_data-helpers.mjs";

makeSupervisorEnv("front-door-");
const { createPublicServer } = await import("../../tools/supervisor/lib/public-server.mjs");
const { createFrontDoor } = await import("../../tools/supervisor/lib/front-door.mjs");
const { state } = await import("../../tools/supervisor/lib/state.mjs");

const PROOF = "a".repeat(64);
const OTHER = "b".repeat(64);
const armed = () => createFrontDoor({ behindBastion: true, proof: PROOF });

/** Drive the public server's real request handler for a request from `peer`.
 *  Resolves with what the handler answered. */
function send(server, { peer, url = "/api/fs?op=list&path=/", method = "GET", headers = {} }) {
  return new Promise((resolve) => {
    const req = {
      url,
      method,
      headers: { host: "bos-bob:8090", ...headers },
      socket: { remoteAddress: peer },
      pipe() {},
      on() { return req; },
    };
    let status = 0;
    const res = {
      headersSent: false,
      writeHead(s) { status = s; res.headersSent = true; return res; },
      setHeader() {},
      end(body) { resolve({ status, body: String(body ?? "") }); },
    };
    server.emit("request", req, res);
  });
}

/** Drive the real upgrade handler; resolves with what reached the socket. */
function sendUpgrade(server, { peer, url = "/__supervisor/services/terminal/ws", headers = {} }) {
  return new Promise((resolve) => {
    let written = "";
    const socket = {
      remoteAddress: peer,
      writable: true,
      write(c) { written += String(c); return true; },
      end(c) { if (c) written += String(c); resolve({ written, destroyed: false }); },
      destroy() { resolve({ written, destroyed: true }); },
      on() { return socket; },
    };
    const req = { url, method: "GET", headers: { host: "bos-bob:8090", upgrade: "websocket", ...headers }, socket };
    server.emit("upgrade", req, socket, Buffer.alloc(0));
  });
}

// With no base running, an admitted request is answered 502 "No base version"
// by the router — so 502 means "through the door", 403 means "refused at it".

test("another container (a non-loopback peer) without the proof is refused — the cross-user curl", async () => {
  const server = createPublicServer(armed());
  const res = await send(server, { peer: "172.18.0.7" });
  assert.equal(res.status, 403);
});

test("a non-loopback request with another container's proof is refused", async () => {
  const server = createPublicServer(armed());
  const res = await send(server, { peer: "172.18.0.7", headers: { "x-bos-bastion-proof": OTHER } });
  assert.equal(res.status, 403);
});

test("/__supervisor/* from a non-loopback peer without the proof is refused too", async () => {
  const server = createPublicServer(armed());
  const res = await send(server, { peer: "::ffff:172.18.0.7", url: "/__supervisor/state" });
  assert.equal(res.status, 403);
});

test("the Bastion (non-loopback, carrying this container's proof) is let through", async () => {
  const server = createPublicServer(armed());
  const res = await send(server, { peer: "172.18.0.2", headers: { "x-bos-bastion-proof": PROOF } });
  assert.equal(res.status, 502);
});

test("loopback callers — the container's own processes — need no proof", async () => {
  const server = createPublicServer(armed());
  for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    const res = await send(server, { peer });
    assert.equal(res.status, 502, peer);
  }
});

test("a container created without a proof admits loopback only, and says why", async () => {
  const server = createPublicServer(createFrontDoor({ behindBastion: true, proof: "" }));
  const refused = await send(server, { peer: "172.18.0.2", headers: { "x-bos-bastion-proof": "" } });
  assert.equal(refused.status, 403);
  assert.match(refused.body, /without a Bastion proof/);
  assert.equal((await send(server, { peer: "127.0.0.1" })).status, 502);
});

test("a BOS not behind the Bastion has no door to keep", async () => {
  const server = createPublicServer(createFrontDoor({ behindBastion: false, proof: "" }));
  assert.equal((await send(server, { peer: "192.168.1.20" })).status, 502);
});

test("WebSocket upgrades pass the same door", async () => {
  const server = createPublicServer(armed());
  const refused = await sendUpgrade(server, { peer: "172.18.0.7" });
  assert.match(refused.written, /^HTTP\/1\.1 403/);
  // Admitted: routed onward — with no base and no such service it is dropped,
  // but never answered 403.
  const admitted = await sendUpgrade(server, { peer: "172.18.0.2", url: "/_next/webpack-hmr", headers: { "x-bos-bastion-proof": PROOF } });
  assert.doesNotMatch(admitted.written, /403/);
});

test("the proof is never forwarded past the door", async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => { seen.push(req.headers); res.end("ok"); });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  state.base = { role: "base", port: upstream.address().port, state: "ready" };
  const server = createPublicServer(armed());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: server.address().port, path: "/", headers: { "x-bos-bastion-proof": PROOF } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }).on("error", reject);
    });
    assert.equal(status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]["x-bos-bastion-proof"], undefined);
  } finally {
    state.base = null;
    server.close();
    upstream.close();
  }
});

// ── S5: a service secret reaches only its own service ───────────────────────
//
// Reproduction: a request the Bastion routed by a service secret
// (`x-bos-auth-scope: secret:<service>`) reached any path in the container —
// BOS checked the scope only on /api/secrets — so a WebDAV password or a
// webhook token could read every file or promote code. The Bastion now refuses
// out-of-scope paths (tests/bastion/proxy-secret-scope.test.ts); the door
// refuses them again, by the same declaration (gateway-contract.cjs,
// secretMayReach), so a Bastion that forgot would not be enough.

const fromBastion = (scope) => ({ peer: "172.18.0.2", headers: { "x-bos-bastion-proof": PROOF, "x-bos-auth-scope": scope } });

test("a secret-scoped request cannot reach BOS's API or the control surface", async () => {
  const server = createPublicServer(armed());
  for (const url of ["/api/fs?op=list&path=/", "/__supervisor/promote", "/__supervisor/services/terminal/x"]) {
    const res = await send(server, { ...fromBastion("secret:webdav-vfs-mount"), url, method: "POST" });
    assert.equal(res.status, 403, url);
  }
});

test("a secret-scoped request cannot climb out of its service with dot segments", async () => {
  const server = createPublicServer(armed());
  for (const url of ["/__supervisor/services/webdav-vfs-mount/../../api/fs", "/__supervisor/services/webdav-vfs-mount/%2e%2e/%2e%2e/__supervisor/promote"]) {
    const res = await send(server, { ...fromBastion("secret:webdav-vfs-mount"), url });
    assert.equal(res.status, 403, url);
  }
});

test("a secret-scoped request reaches its own service; a webhook secret its receiver", async () => {
  const server = createPublicServer(armed());
  // Admitted: routed on to the service, which is not running here (502).
  const own = await send(server, { ...fromBastion("secret:webdav-vfs-mount"), url: "/__supervisor/services/webdav-vfs-mount/Documents/", method: "PROPFIND" });
  assert.equal(own.status, 502);
  const hook = await send(server, { ...fromBastion("secret:gitlab-webhook"), url: "/api/integrations/webhooks/gitlab/webhooks", method: "POST" });
  assert.equal(hook.status, 502);
});

test("a session-scoped request is not confined", async () => {
  const server = createPublicServer(armed());
  const res = await send(server, { ...fromBastion("session"), url: "/api/fs?op=list&path=/" });
  assert.equal(res.status, 502);
});

test("a Browser proxy claim is confined to proxy GETs", async () => {
  const server = createPublicServer(armed());
  const claim = fromBastion("browser-proxy");
  const url = "/api/proxy/https/example.test/docs/";
  assert.equal((await send(server, { ...claim, url })).status, 502);
  assert.equal((await send(server, { ...claim, url, method: "POST" })).status, 403);
  assert.equal((await send(server, { ...claim, url: "/api/fs" })).status, 403);
});

test("a secret-scoped WebSocket upgrade opens only its own service's socket", async () => {
  const server = createPublicServer(armed());
  const other = await sendUpgrade(server, { ...fromBastion("secret:webdav-vfs-mount"), url: "/__supervisor/services/terminal/ws" });
  assert.match(other.written, /^HTTP\/1\.1 403/);
});
