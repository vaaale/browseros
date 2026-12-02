// A plugin's routes answer BOS's own pages, not another site — and what a
// handler logs lands in BOS's logger under its item; BOS has one same-origin
// guard (spec 057 G-7, fact 10; design §3.10 "Server: the plugin route", §8
// rows 30 and 34).
//
//   npm run test:unit -- tests/apps/plugin-route-origin.test.ts
//
// The guard existed once, private to src/app/api/compaction/route.ts. A second
// route needing it would have meant a second copy of a security policy.
//
// /api/plugin/<id>/<path> served any caller. A no-CORS "simple" request from
// another site reaches the handler even though its response is unreadable, so a
// page anywhere on the web could make an installed plugin act — post a message,
// spend a model call — on the user's BOS. And the handler's `ctx.log` went to
// `console.*` (`[plugin:<id>] …`), outside the logs BOS keeps and searches.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { GET, POST } from "../../src/app/api/plugin/[pluginId]/[...path]/route";
import { isSameOriginRequest } from "../../src/lib/http/same-origin";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("plugin-route-origin");
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete (globalThis as Record<string, unknown>).__pluginRouteHits;
  await env.cleanup();
});

const PLUGIN = `
  sdk.registerRoute(id, "POST", "/act", async (_req, ctx) => {
    globalThis.__pluginRouteHits = (globalThis.__pluginRouteHits || 0) + 1;
    ctx.log.info("acted");
    ctx.log.warn("careful");
    return Response.json({ acted: true });
  });
  sdk.registerRoute(id, "GET", "/broken", async () => { throw new Error("the card file is missing"); });
  sdk.registerRoute(id, "GET", "/app", async () => new Response("<script src='app/main.js'></script>", { headers: { "content-type": "text/html" } }));
  sdk.registerRoute(id, "GET", "/app/main.js", async () => new Response("console.log(1)", { headers: { "content-type": "application/javascript" } }));
  sdk.registerRoute(id, "POST", "/app/main.js", async () => Response.json({ acted: true }));
  sdk.registerRoute(id, "GET", "/application", async () => Response.json({ acted: true }));
  return { activate: async () => {} };`;

/** An item with the plugin above; `servesApp` declares a plugin-served app
 *  (app.json's `appUrl`), as the marketplace's "plugin-served" runtime does. */
async function item(opts: { servesApp?: boolean } = {}): Promise<string> {
  const id = `route-origin-${process.pid}-${++seq}`;
  const files = opts.servesApp ? { "app/app.json": JSON.stringify({ name: id, appUrl: `/api/plugin/${id}/app` }) } : undefined;
  await installOwnItem({ id, plugin: PLUGIN, files });
  return id;
}

const hits = () => ((globalThis as Record<string, unknown>).__pluginRouteHits as number | undefined) ?? 0;

function request(handler: typeof GET, id: string, path: string, headers: Record<string, string> = {}) {
  return handler(new NextRequest(`http://bos.test/api/plugin/${id}/${path}`, { method: handler === POST ? "POST" : "GET", headers }), {
    params: Promise.resolve({ pluginId: id, path: path.split("/") }),
  });
}

for (const site of ["cross-site", "same-site"]) {
  test(`a ${site} caller is refused with the reason, and the handler never runs`, async () => {
    const id = await item();
    const res = await request(POST, id, "act", { "sec-fetch-site": site });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/BOS's own pages|another (site|origin)/);
    expect(hits()).toBe(0);
  });
}

for (const site of ["same-origin", "none", undefined]) {
  test(`a caller with Sec-Fetch-Site ${site ?? "absent"} is served`, async () => {
    const id = await item();
    const res = await request(POST, id, "act", site ? { "sec-fetch-site": site } : {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ acted: true });
    expect(hits()).toBe(1);
  });
}

test("a handler's ctx.log lands in BOS's logger under bos-plugin.<id>", async () => {
  const id = await item();
  const { records } = await captureLogs(() => request(POST, id, "act"));
  const own = records.filter((r) => r.component === `bos-plugin.${id}`);
  expect(own.map((r) => [r.level, r.msg])).toEqual([
    ["info", "acted"],
    ["warn", "careful"],
  ]);
});

test("a handler that throws answers 500 with its message, logged with its cause under bos-plugin.<id>", async () => {
  const id = await item();
  const { result: res, records } = await captureLogs(() => request(GET, id, "broken"));
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toBe("the card file is missing");
  const failure = records.find((r) => r.component === `bos-plugin.${id}` && r.level === "error");
  expect(failure?.msg).toContain("GET /broken");
  expect(JSON.stringify(failure?.err)).toContain("the card file is missing");
});

// A plugin-served app runs in an OPAQUE-origin frame (a marketplace app, 028).
// Its own page is loaded by BOS's page (same-origin), but every script, style
// and image it then loads comes from an opaque origin, so arrives cross-site.
// Those are its app's files — static content, as /apps/<id>/ serves to every
// other opaque app — and refusing them would leave the app a blank page.
test("a plugin-served app's own files load in its opaque frame; nothing else there is let through", async () => {
  const id = await item({ servesApp: true });
  const crossSite = { "sec-fetch-site": "cross-site" };

  expect((await request(GET, id, "app", crossSite)).status).toBe(200);
  const script = await request(GET, id, "app/main.js", crossSite);
  expect(script.status).toBe(200);
  expect(await script.text()).toBe("console.log(1)");

  expect((await request(POST, id, "app/main.js", crossSite)).status).toBe(403);
  expect((await request(GET, id, "application", crossSite)).status).toBe(403);
  expect((await request(POST, id, "act", crossSite)).status).toBe(403);
  expect(hits()).toBe(0);
});

test("an item that declares no plugin-served app gets no such exception", async () => {
  const id = await item();
  expect((await request(GET, id, "app/main.js", { "sec-fetch-site": "cross-site" })).status).toBe(403);
});

// ---------------------------------------------------------------- the guard

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const guarded = (site?: string) => new Request("http://bos.test/api/x", site ? { headers: { "sec-fetch-site": site } } : {});

test("BOS's own pages, a navigation and a server-side caller pass; another origin does not", () => {
  expect(isSameOriginRequest(guarded())).toBe(true);
  expect(isSameOriginRequest(guarded("same-origin"))).toBe(true);
  expect(isSameOriginRequest(guarded("none"))).toBe(true);
  expect(isSameOriginRequest(guarded("same-site"))).toBe(false);
  expect(isSameOriginRequest(guarded("cross-site"))).toBe(false);
});

// One exception, which decides nothing: src/proxy.ts's matcher names the header
// so that Next runs the proxy only for the requests the guard refuses (Next
// truncates the body of any request its proxy runs for). It must be a literal
// there, and tests/http/cross-site-writes.test.ts holds it to the guard value
// by value.
test("the Sec-Fetch-Site test lives in src/lib/http/same-origin.ts only (and the proxy's matcher)", () => {
  const readers = sourceFiles(SRC)
    .filter((file) => /sec-fetch-site/i.test(readFileSync(file, "utf8")))
    .map((file) => relative(SRC, file).split("\\").join("/"));
  expect(readers.sort()).toEqual(["lib/http/same-origin.ts", "proxy.ts"]);
});
