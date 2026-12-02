// REPRODUCTION — any web page opened in the Browser app had full access to BOS
// (apps/002-browser-app FR-008, SC-003):
//   npm run test:unit -- tests/net/proxy-sandbox.test.ts
//
// The Browser frames a page from BOS's own proxy, i.e. from BOS's own origin
// (src/apps/browser/index.tsx):
//
//     <iframe src="/api/proxy/https/evil.example/" …
//             sandbox="allow-scripts allow-forms allow-popups allow-same-origin" />
//
// `allow-same-origin` on a same-origin URL is no sandbox at all: the page could
// `parent.fetch("/api/fs", …)` (write the user's files), start assistant runs,
// read `parent.document` and BOS's localStorage — and src/proxy.ts's cross-site
// guard saw every one of those requests as `same-origin`. And the proxy route
// (src/app/api/proxy/[[...path]]/route.ts) answered with only a Content-Type, so
// a plain link to `/api/proxy/https/evil.example/` ran the attacker's script at
// BOS's origin outside the Browser too — no frame needed.
//
// The fix gives the page an opaque origin twice over: the frame drops
// `allow-same-origin`, and every proxy answer carries the same tokens as
// `Content-Security-Policy: sandbox …` (+ nosniff), so the page is sandboxed
// however it is opened. Because its origin is now opaque, the page's own
// fetch/XHR (rerouted to the proxy by the rewrite shim), its module scripts and
// its web fonts are CORS requests to BOS — the proxy answers them with
// `Access-Control-Allow-Origin: *` and never with credentials.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/proxy/[[...path]]/route";
import { _setNetworkForTests } from "../../src/lib/ssrf/fetch-public";
import * as appSandbox from "../../src/os/app-sandbox";
import { startServer, testNetwork, type LoopbackServer } from "./_servers";

const proxy = (target: string) => GET(new NextRequest(`http://bos/api/proxy/${target}`));

/** What the proxied page's answer is sandboxed with: an opaque origin, never BOS's. */
function sandboxTokens(res: Response): string[] {
  const csp = res.headers.get("content-security-policy") ?? "";
  const m = /^sandbox(?:\s+(.*))?$/.exec(csp.trim());
  expect(m, `Content-Security-Policy is a sandbox, got "${csp}"`).not.toBeNull();
  return (m![1] ?? "").split(/\s+/).filter(Boolean);
}

test.describe("every proxy answer is a sandboxed document, whatever its type", () => {
  let site: LoopbackServer;
  let restore: () => void;

  test.beforeEach(async () => {
    site = await startServer("127.0.0.1", (req, res) => {
      const types: Record<string, string> = {
        "/": "text/html",
        "/style.css": "text/css",
        "/app.js": "text/javascript",
        "/logo.svg": "image/svg+xml",
        "/data.json": "application/json",
      };
      if (req.url === "/missing") {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("<script>parent.fetch('/api/fs')</script>not found");
        return;
      }
      res.writeHead(200, { "content-type": types[req.url ?? ""] ?? "application/octet-stream" });
      res.end(req.url === "/" ? '<html><head></head><body><link href="/style.css"><img src="./logo.svg"></body></html>' : "x");
    });
    restore = _setNetworkForTests(testNetwork({ "evil.example": ["198.51.100.66"] }, { "198.51.100.66": site }));
  });
  test.afterEach(async () => {
    restore();
    await site.close();
  });

  for (const path of ["/", "/missing", "/style.css", "/app.js", "/logo.svg", "/data.json"]) {
    test(`${path}: sandboxed without allow-same-origin, not sniffable, readable by the opaque page without credentials`, async () => {
      const res = await proxy(`http/evil.example${path}`);
      expect(res.status).toBe(path === "/missing" ? 404 : 200);

      const tokens = sandboxTokens(res);
      expect(tokens).not.toContain("allow-same-origin");
      expect(tokens.join(" ")).toBe(appSandbox.UNTRUSTED_APP_SANDBOX);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    });
  }

  test("a refused or failed fetch is answered sandboxed too", async () => {
    for (const res of [await proxy("http/127.0.0.1/"), await proxy("http/nowhere.example/")]) {
      expect([403, 502]).toContain(res.status);
      expect(sandboxTokens(res)).not.toContain("allow-same-origin");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("the ticket stays on rewritten resource paths and out of referrers", async () => {
    const res = await GET(new NextRequest("http://bos/api/proxy/http/evil.example/", {
      headers: { "x-bos-auth-scope": "browser-proxy", "x-bos-proxy-ticket": "signed.fixture.value" },
    }));
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const html = await res.text();
    expect(html).toContain('href="/api/proxy/_ticket/signed.fixture.value/http/evil.example/style.css"');
    expect(html).toContain('src="/api/proxy/_ticket/signed.fixture.value/http/evil.example/logo.svg"');
  });
});

test("the Browser frames a page without allow-same-origin, with the same tokens the proxy sends", () => {
  // The unit suite has no DOM (react-dom/server refuses to load under
  // --conditions=react-server), so the frame's attribute is read from the
  // component: a literal, or the name of a constant of src/os/app-sandbox.ts.
  const source = readFileSync(join(__dirname, "../../src/apps/browser/index.tsx"), "utf8");
  const frames = [...source.matchAll(/<iframe\b[\s\S]*?\/>/g)].map((m) => m[0]);
  expect(frames).toHaveLength(1);
  const attr = /\bsandbox=(?:"([^"]*)"|\{\s*(\w+)\s*\})/.exec(frames[0]);
  expect(attr, "the Browser's frame has a sandbox attribute").not.toBeNull();
  const tokens = attr![1] ?? (appSandbox as Record<string, unknown>)[attr![2]];
  expect(typeof tokens, `sandbox={${attr![2]}} names a string constant of src/os/app-sandbox.ts`).toBe("string");
  expect((tokens as string).split(/\s+/)).not.toContain("allow-same-origin");
  expect(tokens).toBe(appSandbox.UNTRUSTED_APP_SANDBOX);
});
