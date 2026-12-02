import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect, type Frame, type Page } from "@playwright/test";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";

// An opaque-origin marketplace app talks to its OWN item's plugin, and hears
// its events, through the parent frame — and a plugin update reaches it live
// (spec 057 FR-019, FR-020, AS7.1–AS7.3, R-reload; design §3.10, §8 row 41).
//
//   npm run test:e2e -- e2e/057-plugin-channel.spec.ts
//
// The unit tests prove each half (tests/apps/plugin-broker.test.ts,
// plugin-subscribe.test.ts, plugin-events.test.ts, iframe-sdk-plugin-events
// .test.ts) against fakes. Only a browser can prove the parts between them: a
// sandboxed frame without allow-same-origin really cannot fetch BOS, the SDK's
// messages really reach the parent's broker, `%2e%2e` is refused before the
// browser normalises it, and an update pulled by a sync is the code that
// answers the app's next call — the live proof of R-reload.
//
// Everything is real: a git marketplace on disk, added and installed through
// /api/marketplace with consent (`trust`), the capability granted through its
// route. Ids are this spec's own; afterAll removes all of it.

const DATA_DIR = suiteDataDir(process.env);
const SOURCE = path.join(rigRoot(process.env), "e2e-057-plugin-channel-market");
const MARKET = "e2e-057-channel-market";
const APP_ID = "e2e-057-channel";
const OTHER_ID = "e2e-057-other";
const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 254, 255];

const pluginCode = (version: string) => `module.exports = function (sdk) {
  const id = "${APP_ID}";
  const VERSION = "${version}";
  sdk.registerRoute(id, "GET", "/version", async () => Response.json({ version: VERSION }));
  sdk.registerRoute(id, "POST", "/echo", async (req) => Response.json({ got: await req.json(), version: VERSION }));
  sdk.registerRoute(id, "GET", "/image.png", async () => new Response(Buffer.from(${JSON.stringify(PNG)}), { headers: { "content-type": "image/png" } }));
  sdk.registerRoute(id, "POST", "/emit", async (req) => {
    const { from, count } = await req.json();
    for (let i = 0; i < count; i++) sdk.events.emit({ n: from + i, version: VERSION });
    return Response.json({ ok: true });
  });
  return { activate: async () => {} };
};
`;

const OTHER_PLUGIN = `module.exports = function (sdk) {
  sdk.registerRoute("${OTHER_ID}", "GET", "/secret", async () => Response.json({ secret: "another item's" }));
  return { activate: async () => {} };
};
`;

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Channel</title></head>
<body><b data-testid="ready">ready</b></body></html>`;

function pluginManifest(id: string) {
  return JSON.stringify({ id, name: id, version: "1.0.0", entry: "index.js" });
}

function write(rel: string, content: string) {
  const file = path.join(SOURCE, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });

/** A marketplace repository: the app + plugin item, and a second item whose
 *  route the app must never reach. */
function writeMarketplaceRepo() {
  rmSync(SOURCE, { recursive: true, force: true });
  mkdirSync(SOURCE, { recursive: true });
  write(`items/${APP_ID}/app/index.html`, APP_HTML);
  write(`items/${APP_ID}/app/app.json`, JSON.stringify({ id: APP_ID, name: "E2E Channel", capabilities: ["plugin"] }));
  write(`items/${APP_ID}/plugin/bos-plugin.json`, pluginManifest(APP_ID));
  write(`items/${APP_ID}/plugin/index.js`, pluginCode("v1"));
  write(`items/${OTHER_ID}/plugin/bos-plugin.json`, pluginManifest(OTHER_ID));
  write(`items/${OTHER_ID}/plugin/index.js`, OTHER_PLUGIN);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Channel Market",
      version: "1",
      items: [
        {
          id: APP_ID,
          name: "E2E Channel",
          description: "an app and its plugin",
          app: { entrypoint: `items/${APP_ID}/app`, runtime: "iframe" },
          serverPlugin: { entrypoint: `items/${APP_ID}/plugin`, version: "1.0.0" },
        },
        { id: OTHER_ID, name: "E2E Other", description: "another item", serverPlugin: { entrypoint: `items/${OTHER_ID}/plugin`, version: "1.0.0" } },
      ],
    }),
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

async function marketplace(page: Page, body: Record<string, unknown>) {
  return page.request.post("/api/marketplace", { data: body });
}

/** Open the app and return its frame — opaque-origin: marketplace provenance. */
async function openApp(page: Page): Promise<Frame> {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId(`dock-${APP_ID}`).click();
  await expect(page.frameLocator(`iframe[title="App: ${APP_ID}"]`).getByTestId("ready")).toBeVisible({ timeout: 30_000 });
  const frame = page.frames().find((f) => f.url().includes(`/apps/${APP_ID}`));
  if (!frame) throw new Error("the app's frame is not on the page");
  return frame;
}

/** Call the app's own plugin from inside its frame; a rejection comes back as `{rejected}`. */
function call(frame: Frame, path: string, init?: Record<string, unknown>) {
  return frame.evaluate(
    ([p, i]) =>
      (window as unknown as { __bos: { plugin: { call: (p: string, i?: unknown) => Promise<{ status: number; contentType: string; body: unknown }> } } }).__bos.plugin
        .call(p, i)
        .then(
          (r) => ({ status: r.status, contentType: r.contentType, body: r.body instanceof ArrayBuffer ? Array.from(new Uint8Array(r.body)) : r.body }),
          (e: Error) => ({ rejected: e.message }),
        ),
    [path, init] as const,
  );
}

type Heard = { kind: string; seq?: number; event?: { n: number; version: string } };

const subscribe = (frame: Frame) =>
  frame.evaluate(() => {
    const w = window as unknown as { __heard: Heard[]; __off: () => void; __bos: { plugin: { subscribe: (cb: (e: Heard) => void) => () => void } } };
    w.__heard = w.__heard ?? [];
    w.__off = w.__bos.plugin.subscribe((e) => w.__heard.push(e));
  });
const unsubscribe = (frame: Frame) => frame.evaluate(() => (window as unknown as { __off: () => void }).__off());
const heard = (frame: Frame) => frame.evaluate(() => (window as unknown as { __heard: Heard[] }).__heard);

test.describe.configure({ mode: "serial" });

test.describe("The plugin channel (057)", () => {
  test.beforeAll(async ({ request }) => {
    writeMarketplaceRepo();
    const added = await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } });
    expect(added.status(), await added.text()).toBe(200);
    for (const itemId of [APP_ID, OTHER_ID]) {
      const installed = await installMarketplaceFixture(request, MARKET, itemId);
      expect(installed.status(), await installed.text()).toBe(200);
    }
    const granted = await request.put(`/api/apps/${APP_ID}/capabilities`, { data: { capabilities: ["plugin"] } });
    expect(granted.status(), await granted.text()).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    for (const itemId of [APP_ID, OTHER_ID]) await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    // A capability grant is BOS-owned state that deliberately survives uninstall.
    rmSync(path.join(DATA_DIR, "system", "config", APP_ID), { recursive: true, force: true });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("JSON and bytes, both ways, from an app that cannot fetch BOS itself", async ({ page }) => {
    const frame = await openApp(page);

    // The premise: this frame is opaque-origin, so its own fetch of the route fails.
    const direct = await frame.evaluate(() => fetch(`/api/plugin/e2e-057-channel/version`).then((r) => `ok:${r.status}`, () => "blocked"));
    expect(direct).toBe("blocked");

    expect(await call(frame, "echo", { method: "POST", body: { card: "Ada" } })).toEqual({
      status: 200,
      contentType: "application/json",
      body: { got: { card: "Ada" }, version: "v1" },
    });
    expect(await call(frame, "image.png")).toEqual({ status: 200, contentType: "image/png", body: PNG });
  });

  test("another item's plugin is out of reach — by name, and by a path that would climb to it", async ({ page }) => {
    // The other item's route is live: refusing to reach it means something.
    expect(await (await page.request.get(`/api/plugin/${OTHER_ID}/secret`)).json()).toEqual({ secret: "another item's" });
    const frame = await openApp(page);

    const named = await call(frame, "secret", { itemId: OTHER_ID });
    expect(named).toEqual({ rejected: `app "${APP_ID}" may call only its own plugin, not "${OTHER_ID}"` });
    for (const climb of [`%2e%2e/${OTHER_ID}/secret`, `.%2e/${OTHER_ID}/secret`, `../${OTHER_ID}/secret`]) {
      const res = (await call(frame, climb)) as { rejected?: string };
      expect(res.rejected, climb).toMatch(/outside its target/);
    }
  });

  test("events arrive in order; a frame that subscribes again resumes after the last one it heard", async ({ page }) => {
    const frame = await openApp(page);
    await subscribe(frame);
    await call(frame, "emit", { method: "POST", body: { from: 1, count: 3 } });
    await expect.poll(async () => (await heard(frame)).filter((e) => e.kind === "event").length).toBe(3);

    await unsubscribe(frame);
    await call(frame, "emit", { method: "POST", body: { from: 4, count: 2 } });
    await subscribe(frame);
    await expect.poll(async () => (await heard(frame)).filter((e) => e.kind === "event").length).toBe(5);

    const events = (await heard(frame)).filter((e) => e.kind === "event");
    expect(events.map((e) => e.event?.n)).toEqual([1, 2, 3, 4, 5]);
    const seqs = events.map((e) => e.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(5);
  });

  // R-reload: a sync that pulls new plugin code reloads the plugin, and the
  // NEXT call is answered by the new code — no restart. The open event stream
  // survives the reload: the ring belongs to the item, not to a plugin instance.
  test("a sync with consent reloads the plugin live: the new code answers, and the open stream keeps going", async ({ page }) => {
    const frame = await openApp(page);
    expect(await call(frame, "version")).toMatchObject({ body: { version: "v1" } });
    await subscribe(frame);
    await call(frame, "emit", { method: "POST", body: { from: 100, count: 1 } });
    await expect.poll(async () => (await heard(frame)).some((e) => e.event?.n === 100)).toBe(true);

    write(`items/${APP_ID}/plugin/index.js`, pluginCode("v2"));
    git("commit", "-q", "-am", "v2");

    const asked = await marketplace(page, { op: "sync", id: MARKET });
    expect(asked.status()).toBe(409);
    const { code, commit } = (await asked.json()) as { code: string; commit: string };
    expect(code).toBe("plugin-consent-required");
    const synced = await marketplace(page, { op: "sync", id: MARKET, trust: true, commit });
    expect(synced.status(), await synced.text()).toBe(200);
    expect(((await synced.json()) as { reloaded: string[] }).reloaded).toContain(APP_ID);

    expect(await call(frame, "version")).toMatchObject({ body: { version: "v2" } });
    await call(frame, "emit", { method: "POST", body: { from: 101, count: 1 } });
    await expect.poll(async () => (await heard(frame)).find((e) => e.event?.n === 101)?.event?.version).toBe("v2");
  });
});
