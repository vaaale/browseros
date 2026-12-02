// Shared fixture: a fake Next.js-server stand-in used to let proc.mjs/
// base.mjs/build.mjs/preview.mjs/control.mjs tests reach real "ready" states
// (startProc/waitHealthy) without a real Next.js install. The same script
// body is used two ways:
//  - as a fake `npx` binary (PATH-prepended) — proc.mjs's startProc always
//    spawns `npx next start -p <port>` directly, with no indirection point
//    to override, so intercepting `npx` itself is the only lever.
//  - as base's own `npm run dev` script (package.json's "dev" — `npm run
//    dev -- -p <port>` appends `-p <port>` as extra args to whatever "dev"
//    runs, so pointing "dev" at `node <this file>` reaches the identical
//    argv shape).
// It answers GET /api/health with {ok:true} (matching proc.mjs's
// waitHealthy) unless FAKE_SERVER_UNHEALTHY=1 is set in its env, in which
// case it accepts the TCP connection (so probeOnce sees the port as
// occupied) but never answers health checks.
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";

const FAKE_SERVER_BODY = `#!/usr/bin/env node
import http from "node:http";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
// FAKE_ARGV_FILE: record how the Supervisor invoked the server.
if (process.env.FAKE_ARGV_FILE) writeFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify(args));
const port = Number(args[args.indexOf("-p") + 1]);
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    if (process.env.FAKE_SERVER_UNHEALTHY === "1") { req.socket.destroy(); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("ok");
});
server.listen(port, "127.0.0.1");
// FAKE_SERVER_EXITS_AFTER_MS: become ready, then die on our own — what a real
// preview did when an installed item's entrypoint called process.exit(0) in
// BOS's own thread. Health then never succeeds, and the reason must be the
// EXIT, not a timeout that never elapsed.
if (process.env.FAKE_SERVER_EXITS_AFTER_MS) {
  setTimeout(() => process.exit(0), Number(process.env.FAKE_SERVER_EXITS_AFTER_MS));
}
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;

export function writeFakeServerScript(destPath) {
  writeFileSync(destPath, FAKE_SERVER_BODY);
  chmodSync(destPath, 0o755);
  return destPath;
}

/** Prepends a directory containing a fake `npx` to PATH so proc.mjs's
 *  `spawn("npx", ["next", "start", "-p", port])` finds it before any real
 *  npx. Returns { bin, restore }. */
export function installFakeNpx() {
  const bin = mkdtempSync(join(tmpdir(), "fake-npx-bin-"));
  writeFakeServerScript(join(bin, "npx"));
  const original = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${original}`;
  return { bin, restore: () => { process.env.PATH = original; } };
}

// The REAL shape of a version's process group: `npx next start` is
// npm -> sh -> next-server, and the Supervisor tracks only the leader.
// npm dies at once on SIGTERM; next-server handles it GRACEFULLY — it stops
// accepting, then waits for every open request to finish before exiting, and
// a long-lived stream (the desktop's event feed, through the Supervisor's
// proxy) never finishes. This fixture reproduces exactly that: a shell leader
// (default SIGTERM action: die) and a node server child in the same group that
// closes gracefully on SIGTERM and writes its pid to $FAKE_SERVER_PID_FILE.
const GRACEFUL_SERVER_BODY = `
import http from "node:http";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-p") + 1]);
if (process.env.FAKE_SERVER_PID_FILE) writeFileSync(process.env.FAKE_SERVER_PID_FILE, String(process.pid));
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/stream") {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    const t = setInterval(() => res.write("{}\\n"), 200); // never ends, like a ping-kept feed
    req.on("close", () => clearInterval(t));
    return;
  }
  res.end("ok");
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

/** Prepends a fake `npx` that is a SHELL running the server as its child —
 *  npm's real leader/child split. Returns { bin, restore }. */
export function installFakeNpxChain() {
  const bin = mkdtempSync(join(tmpdir(), "fake-npx-chain-"));
  writeFileSync(join(bin, "server.mjs"), GRACEFUL_SERVER_BODY);
  writeFileSync(join(bin, "npx"), `#!/bin/sh\nnode "${join(bin, "server.mjs")}" "$@" &\nwait\n`);
  chmodSync(join(bin, "npx"), 0o755);
  const original = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${original}`;
  return { bin, restore: () => { process.env.PATH = original; } };
}
