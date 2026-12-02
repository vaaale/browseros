// A page on another origin cannot make BOS change state — one guard, in front of
// every state-changing /api route.
//
//   npm run test:unit -- tests/http/cross-site-writes.test.ts
//
// The reproduction. A marketplace app runs in an opaque-origin sandbox (or the
// user visits any web page) and sends a no-CORS "simple" request:
//
//   fetch("/api/app-storage", { method: "POST", mode: "no-cors",
//     body: JSON.stringify({ app: "another-app", op: "set", key: "k", value: "v" }) })
//
// `text/plain` needs no preflight, so the browser sends it; the response is
// unreadable, but the HANDLER RAN — it wrote another app's storage. Likewise
// /api/fs (write, delete), /api/assistant/runs, /api/marketplace (add, install
// with `trust: true`, remove) and every other state-changing route. The guard
// that refuses such a request, `isSameOriginRequest`, was applied in three places
// (compaction's POST, plugin routes, plugin events); every other route served it.
// Only a BOS without Bastion was exposed — behind Bastion the session cookie is
// not sent cross-site — which is how a dev box or a LAN install runs.
//
// The requests below are what a sandboxed frame's browser sends: `Origin: null`,
// `Sec-Fetch-Site: cross-site`. They go through src/proxy.ts the way Next routes
// them (tests/http/_through-next.ts), then the real route handler.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { proxyRunsFor, proxyRunsForEach, throughNext, loadProxy } from "./_through-next";
import { POST as appStoragePost } from "../../src/app/api/app-storage/route";
import { POST as fsPost } from "../../src/app/api/fs/route";
import { appStorage } from "../../src/lib/apps/app-storage";
import { isSameOriginRequest } from "../../src/lib/http/same-origin";

test("the standalone Next matcher can report diagnostics", () => {
  const result = execFileSync(process.execPath, [
    "--require", path.join(__dirname, "_next-matcher.cjs"),
    "-e", 'console.error("matcher diagnostic")',
  ], { input: '{"matcher":["/api/:path*"],"queries":[]}', encoding: "utf8", stdio: "pipe" });
  expect(JSON.parse(result)).toEqual([]);
});

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("cross-site-writes");
});
test.afterEach(async () => {
  await env.cleanup();
});

/** What an opaque-origin sandboxed frame's no-CORS POST carries. */
const SANDBOXED_FRAME = { origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" };
/** Another site on the same registrable domain (another port of the same host). */
const SAME_SITE = { origin: "http://bos.test:9999", "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" };
/** BOS's own page. */
const BOS_PAGE = { origin: "http://bos.test", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
/** A server-side caller — the Supervisor's Node fetch, curl, a webhook sender: no Sec-Fetch-Site. */
const SERVER_SIDE = { "sec-fetch-mode": "cors" };

function post(url: string, headers: Record<string, string>, body: unknown): NextRequest {
  return new NextRequest(`http://bos.test${url}`, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body: JSON.stringify(body),
  });
}

const setOtherAppsKey = (headers: Record<string, string>) =>
  post("/api/app-storage", headers, { app: "victim-app", op: "set", key: "token", value: "attacker" });

test("a sandboxed frame's no-CORS POST cannot write another app's storage", async () => {
  const res = await throughNext(setOtherAppsKey(SANDBOXED_FRAME), appStoragePost);

  expect(res.status).toBe(403);
  expect(await appStorage("victim-app")!.read()).toEqual({});
});

test("a sandboxed frame's no-CORS POST cannot write or delete a VFS file", async () => {
  const written = await throughNext(post("/api/fs", SANDBOXED_FRAME, { op: "write", path: "/pwned.txt", content: "x" }), fsPost);
  expect(written.status).toBe(403);
  expect(existsSync(path.join(env.dir, "vfs", "pwned.txt"))).toBe(false);

  // A file the user has, which the same request shape would delete.
  expect((await throughNext(post("/api/fs", BOS_PAGE, { op: "write", path: "/keep.txt", content: "mine" }), fsPost)).status).toBe(200);
  const deleted = await throughNext(post("/api/fs", SANDBOXED_FRAME, { op: "delete", path: "/keep.txt" }), fsPost);
  expect(deleted.status).toBe(403);
  expect(readFileSync(path.join(env.dir, "vfs", "keep.txt"), "utf8")).toBe("mine");
});

test("another site on the same host (same-site) is refused too", async () => {
  const res = await throughNext(setOtherAppsKey(SAME_SITE), appStoragePost);
  expect(res.status).toBe(403);
  expect(await appStorage("victim-app")!.read()).toEqual({});
});

test("the refusal says why", async () => {
  const res = await throughNext(setOtherAppsKey(SANDBOXED_FRAME), appStoragePost);
  expect(((await res.json()) as { error: string }).error).toMatch(/another origin/i);
});

test("BOS's own page and a server-side caller still write", async () => {
  expect((await throughNext(setOtherAppsKey(BOS_PAGE), appStoragePost)).status).toBe(200);
  expect(await appStorage("victim-app")!.read()).toEqual({ token: "attacker" });

  const supervisorStyle = post("/api/app-storage", SERVER_SIDE, { app: "victim-app", op: "set", key: "token", value: "server" });
  expect((await throughNext(supervisorStyle, appStoragePost)).status).toBe(200);
  expect(await appStorage("victim-app")!.read()).toEqual({ token: "server" });
});

test("a user-initiated navigation (Sec-Fetch-Site: none) is not another origin", async () => {
  expect((await throughNext(setOtherAppsKey({ "sec-fetch-site": "none" }), appStoragePost)).status).toBe(200);
});

test("a cross-site READ is not this guard's — the browser keeps its response unreadable", async () => {
  const req = new NextRequest("http://bos.test/api/app-storage?app=victim-app", { headers: SANDBOXED_FRAME });
  const mod = await loadProxy();
  expect(mod).not.toBeNull();
  const res = await mod!.proxy(req);
  expect(res.headers.get("x-middleware-next")).toBe("1");
});

// ── the matcher ─────────────────────────────────────────────────────────────
//
// Next buffers (and truncates at 10 MB) the body of every request its proxy
// runs for, so the proxy is matched only for requests it would refuse: a
// same-origin upload never passes through it. The matcher therefore restates
// the guard's header test; these pin the two together and to every route.

const API = path.resolve(__dirname, "../../src/app/api");
const STATE_CHANGING = /export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return name === "route.ts" ? [p] : [];
  });
}

/** A concrete URL for a route file: every dynamic segment filled in. */
function urlFor(file: string): string {
  const segments = path.relative(API, path.dirname(file)).split(path.sep).filter(Boolean);
  const filled = segments.map((s) => (s.startsWith("[[...") || s.startsWith("[...") ? "x/y" : s.startsWith("[") ? "x" : s));
  return `http://bos.test/api/${filled.join("/")}`;
}

test("the proxy runs for a cross-site request to every state-changing /api route", async () => {
  const routes = routeFiles(API).filter((f) => STATE_CHANGING.test(readFileSync(f, "utf8")));
  expect(routes.length).toBeGreaterThan(50);
  const runs = await proxyRunsForEach(routes.map((file) => ({ url: urlFor(file), headers: SANDBOXED_FRAME })));
  const missed = routes.filter((_, i) => !runs[i]).map((file) => path.relative(API, file));
  expect(missed).toEqual([]);
});

test("the matcher selects exactly the requests the guard refuses", async () => {
  const values: Array<string | undefined> = [undefined, "", "same-origin", "none", "same-site", "cross-site", "Same-Origin", "same-origin, cross-site"];
  const headersOf = (value: string | undefined): Record<string, string> => (value === undefined ? {} : { "sec-fetch-site": value });
  const runs = await proxyRunsForEach(values.map((value) => ({ url: "http://bos.test/api/fs", headers: headersOf(value) })));
  values.forEach((value, i) => {
    const refused = !isSameOriginRequest(new Request("http://bos.test/api/fs", { headers: headersOf(value) }));
    expect({ value, runs: runs[i] }).toEqual({ value, runs: refused });
  });
});

test("the proxy is for /api only — an app's page and BOS's desktop are never matched", async () => {
  expect(await proxyRunsFor("http://bos.test/api", SANDBOXED_FRAME)).toBe(true);
  expect(await proxyRunsFor("http://bos.test/apps/some-app/", SANDBOXED_FRAME)).toBe(false);
  expect(await proxyRunsFor("http://bos.test/", SANDBOXED_FRAME)).toBe(false);
});

// Judging the matcher must not load Next's node environment into this worker:
// it wraps console.* for good, and with `next/server` loaded first every
// console.error in a later test file threw "Invariant: AsyncLocalStorage
// accessed in runtime where it is not available" (tests/http/_next-matcher.cjs).
test("judging the matcher leaves the worker's console and Next's node environment alone", async () => {
  const consoleError = console.error;
  await proxyRunsFor("http://bos.test/api/fs", SANDBOXED_FRAME);
  expect(console.error).toBe(consoleError);
  expect(Object.keys(require.cache).filter((k) => /next[\\/]dist[\\/]server[\\/]node-environment\.js$/.test(k))).toEqual([]);
});
