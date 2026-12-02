// REPRODUCTION — the Browser app's same-origin proxy fetched private hosts
// (001-desktop-shell FR-039, FR-040, FR-041):
//   npm run test:unit -- tests/net/proxy-private-targets.test.ts
//
// src/app/api/proxy/[[...path]]/route.ts guarded the target like this:
//
//     if (isBlockedHost(target.hostname)) { …403… }
//     upstream = await fetch(target, { …, redirect: "follow" });
//     …
//     return new NextResponse(rewriteHtml(html, upstream.url), { headers: … });   // always 200
//
// and `isBlockedHost` compared the host NAME against a few regexes. So:
//   - `http://[::1]:<port>/` passed (the URL's hostname is "[::1]", never "::1"),
//     as did `[::ffff:127.0.0.1]`, a unique-local `[fd00::1]` and CGNAT 100.64/10;
//   - a public name that RESOLVES to 127.0.0.1 or 10.x passed (only the name was
//     checked);
//   - a public page answering `302 Location: http://127.0.0.1:…/` was followed
//     by fetch itself, after the only check;
//   - every answer was 200, whatever the upstream said.
//
// Each test serves the "private" side from a loopback server and asserts it
// received NOTHING — the guard must refuse before connecting, not after.
// Names are resolved through the network seam (`_setNetworkForTests`); a
// "public" address is dialled to a loopback server by the same seam, so no test
// leaves the machine.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/proxy/[[...path]]/route";
import { _setNetworkForTests } from "../../src/lib/ssrf/fetch-public";
import { startServer, testNetwork, type LoopbackServer } from "./_servers";

const proxy = (target: string) => GET(new NextRequest(`http://bos/api/proxy/${target}`));

const SECRET = "<html><body>internal admin</body></html>";
const serveSecret = (host: string) =>
  startServer(host, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(SECRET);
  });

test.describe("the browser proxy refuses private targets (FR-040, FR-041)", () => {
  let servers: LoopbackServer[] = [];
  let restore: (() => void) | null = null;

  test.afterEach(async () => {
    restore?.();
    restore = null;
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
  });

  test("an IPv6 loopback literal is refused, and nothing is fetched from it", async () => {
    const inside = await serveSecret("::1");
    servers.push(inside);

    const res = await proxy(`http/[::1]:${inside.port}/admin`);

    expect(res.status).toBe(403);
    expect(inside.hits).toEqual([]);
  });

  test("an IPv4-mapped IPv6 literal of a loopback address is refused", async () => {
    const inside = await serveSecret("127.0.0.1");
    servers.push(inside);

    const res = await proxy(`http/[::ffff:127.0.0.1]:${inside.port}/admin`);

    expect(res.status).toBe(403);
    expect(inside.hits).toEqual([]);
  });

  for (const literal of [
    "100.64.0.1", "[fd00::1]", "[fe80::1]", "0.0.0.0", "[::]", "224.0.0.1",
    "169.254.169.254", // cloud metadata
    "172.31.255.255",
    "[::127.0.0.1]", // IPv4-compatible
    "[64:ff9b::a00:1]", // NAT64 of 10.0.0.1
    "[2002:7f00:1::1]", // 6to4 of 127.0.0.1
  ]) {
    test(`the private/reserved literal ${literal} is refused`, async () => {
      const res = await proxy(`http/${literal}/`);
      expect(res.status).toBe(403);
    });
  }

  // Negative controls: a public literal is fetched — through the dial seam, so
  // the test never leaves the machine.
  for (const literal of ["198.51.100.50", "172.32.0.1", "[2001:db8::1]"]) {
    test(`the public literal ${literal} is fetched`, async () => {
      const outside = await startServer("127.0.0.1", (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("public");
      });
      servers.push(outside);
      const address = literal.replace(/^\[|\]$/g, "");
      restore = _setNetworkForTests(testNetwork({}, { [address]: outside }));

      const res = await proxy(`http/${literal}/`);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("public");
    });
  }

  test("a name that resolves to a loopback address is refused, and nothing is fetched", async () => {
    const inside = await serveSecret("127.0.0.1");
    servers.push(inside);
    const net = testNetwork({ "intranet.example": ["127.0.0.1"] }, {});
    restore = _setNetworkForTests(net);

    const res = await proxy(`http/intranet.example:${inside.port}/admin`);

    expect(res.status).toBe(403);
    expect(net.lookups).toEqual(["intranet.example"]);
    expect(net.dials).toEqual([]);
    expect(inside.hits).toEqual([]);
  });

  test("a name with ANY private address among its answers is refused", async () => {
    const net = testNetwork({ "mixed.example": ["198.51.100.7", "10.0.0.5"] }, {});
    restore = _setNetworkForTests(net);

    const res = await proxy("http/mixed.example/");

    expect(res.status).toBe(403);
    expect(net.dials).toEqual([]);
  });

  test("a redirect from a public page to a loopback address is refused, and the private side gets nothing", async () => {
    const inside = await serveSecret("127.0.0.1");
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${inside.port}/admin` });
      res.end();
    });
    servers.push(inside, outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const res = await proxy("http/site.example/start");

    expect(res.status).toBe(403);
    expect(outside.hits).toEqual(["/start"]);
    expect(inside.hits).toEqual([]);
  });

  test("a redirect to a name that resolves privately is refused before any dial to it", async () => {
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(301, { location: "http://intranet.example/admin" });
      res.end();
    });
    servers.push(outside);
    const net = testNetwork(
      { "site.example": ["198.51.100.10"], "intranet.example": ["10.1.2.3"] },
      { "198.51.100.10": outside },
    );
    restore = _setNetworkForTests(net);

    const res = await proxy("http/site.example/");

    expect(res.status).toBe(403);
    expect(net.dials).toEqual(["198.51.100.10:80"]);
  });

  test("a redirect to a non-http scheme is refused", async () => {
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(302, { location: "file:///etc/passwd" });
      res.end();
    });
    servers.push(outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const res = await proxy("http/site.example/");

    expect(res.status).toBe(403);
  });

  test("the connection goes to the address that was checked — the name is resolved once per hop", async () => {
    // DNS rebinding: the first answer is public, every later one private. A
    // guard that checks one lookup and lets the HTTP client resolve again
    // connects to the second answer.
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("public page");
    });
    servers.push(outside);
    let calls = 0;
    const dials: string[] = [];
    restore = _setNetworkForTests({
      lookup: async () => (calls++ === 0 ? [{ address: "198.51.100.20", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]),
      dial: (address, port) => {
        dials.push(`${address}:${port}`);
        if (address !== "198.51.100.20") throw new Error(`dialled the unchecked address ${address}`);
        return { host: outside.host, port: outside.port };
      },
    });

    const res = await proxy("http/rebind.example/");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("public page");
    expect(calls).toBe(1);
    expect(dials).toEqual(["198.51.100.20:80"]);
  });

  test("redirects are capped", async () => {
    const loop = await startServer("127.0.0.1", (req, res) => {
      res.writeHead(302, { location: `/again${req.url}` });
      res.end();
    });
    servers.push(loop);
    restore = _setNetworkForTests(testNetwork({ "loop.example": ["198.51.100.30"] }, { "198.51.100.30": loop }));

    const res = await proxy("http/loop.example/");

    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/redirect/i);
    // The first request and ten redirects followed — then it stops.
    expect(loop.hits.length).toBe(11);
  });
});

test.describe("the browser proxy answers with the upstream status (FR-039)", () => {
  let servers: LoopbackServer[] = [];
  let restore: (() => void) | null = null;

  test.afterEach(async () => {
    restore?.();
    restore = null;
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
  });

  test("a 404 page is answered 404, still rewritten", async () => {
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(404, { "content-type": "text/html" });
      res.end('<html><head></head><body><a href="/home">gone</a></body></html>');
    });
    servers.push(outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const res = await proxy("http/site.example/missing");

    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("/api/proxy/http/site.example/home");
  });

  test("a failing binary resource is answered with its status", async () => {
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(503, { "content-type": "application/octet-stream" });
      res.end(Buffer.from([1, 2, 3]));
    });
    servers.push(outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const res = await proxy("http/site.example/blob");

    expect(res.status).toBe(503);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  });

  test("a followed redirect answers the final page's status and rewrites against its URL", async () => {
    const outside = await startServer("127.0.0.1", (req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { location: "/new/" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<html><head></head><body><img src="pic.png"></body></html>');
    });
    servers.push(outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const res = await proxy("http/site.example/old");

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("/api/proxy/http/site.example/new/pic.png");
  });
});
