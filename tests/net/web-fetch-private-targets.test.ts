// REPRODUCTION — the agent's web_fetch (local path, src/lib/net.ts
// `fetchResource`) shares the browser proxy's SSRF guard, and had the same
// holes (001-desktop-shell FR-040: "the one SSRF guard it shares with the
// agent's web fetch"):
//   npm run test:unit -- tests/net/web-fetch-private-targets.test.ts
//
//     if (isBlockedHost(target.hostname)) throw new Error(`Host … is blocked`);
//     const res = await fetch(target, { …, redirect: "follow" });
//
// `[::1]` passed the name check, a public name resolving to a private address
// passed, and a redirect to a private host was followed after the only check.
// An agent told to "fetch http://[::1]:8090/__supervisor/state" read BOS's own
// control plane.
//
// Driven through the registered `web_fetch` tool, the way the agent loop runs
// it. The private side is a loopback server that must receive nothing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { webSearchTools } from "../../src/lib/assistant/tools/server/web-search";
import type { ToolContext } from "../../src/lib/assistant/tools";
import { _setNetworkForTests } from "../../src/lib/ssrf/fetch-public";
import { startServer, testNetwork, type LoopbackServer } from "./_servers";

const ctx = {
  signal: new AbortController().signal,
  conversationId: "c-test",
  agentId: "test",
  onEvent: () => {},
  elicit: async () => "",
} as unknown as ToolContext;

async function webFetch(url: string): Promise<string> {
  const tool = webSearchTools().web_fetch;
  if (!tool?.execute) throw new Error("missing server tool: web_fetch");
  return String(await tool.execute({ url }, ctx));
}

test.describe("web_fetch refuses private targets", () => {
  let servers: LoopbackServer[] = [];
  let restore: (() => void) | null = null;
  let env: ReturnType<typeof useTestDataDir> | null = null;

  test.beforeEach(() => {
    env = useTestDataDir("web-fetch-private-targets");
  });

  test.afterEach(async () => {
    restore?.();
    restore = null;
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
    await env?.cleanup();
  });

  test("an IPv6 loopback literal is refused, and nothing is fetched", async () => {
    const inside = await startServer("::1", (_req, res) => res.end("supervisor state"));
    servers.push(inside);

    const out = await webFetch(`http://[::1]:${inside.port}/__supervisor/state`);

    expect(out).toMatch(/^Error: web_fetch: .*blocked/);
    expect(inside.hits).toEqual([]);
  });

  test("a name that resolves to a private address is refused", async () => {
    const inside = await startServer("127.0.0.1", (_req, res) => res.end("internal"));
    servers.push(inside);
    const net = testNetwork({ "intranet.example": ["127.0.0.1"] }, {});
    restore = _setNetworkForTests(net);

    const out = await webFetch(`http://intranet.example:${inside.port}/`);

    expect(out).toMatch(/^Error: web_fetch: .*blocked/);
    expect(net.dials).toEqual([]);
    expect(inside.hits).toEqual([]);
  });

  test("a redirect to a private address is refused, and the private side gets nothing", async () => {
    const inside = await startServer("127.0.0.1", (_req, res) => res.end("internal"));
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${inside.port}/` });
      res.end();
    });
    servers.push(inside, outside);
    restore = _setNetworkForTests(testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside }));

    const out = await webFetch("http://site.example/");

    expect(out).toMatch(/^Error: web_fetch: .*blocked/);
    expect(outside.hits).toEqual(["/"]);
    expect(inside.hits).toEqual([]);
  });

  test("a public page is fetched through the vetted address", async () => {
    const outside = await startServer("127.0.0.1", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><p>Hello from outside</p></body></html>");
    });
    servers.push(outside);
    const net = testNetwork({ "site.example": ["198.51.100.10"] }, { "198.51.100.10": outside });
    restore = _setNetworkForTests(net);

    const out = await webFetch("http://site.example/");

    expect(out).toContain("Hello from outside");
    expect(net.dials).toEqual(["198.51.100.10:80"]);
  });
});
