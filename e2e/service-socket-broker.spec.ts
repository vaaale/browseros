import path from "path";
import { createRequire } from "module";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { test, expect } from "@playwright/test";
import { rigOrigins, suiteDataDir } from "./rig/env.mjs";

// A marketplace app's socket to its own service must carry the user's session.
//
// REPRODUCTION (2026-10-15, production): the Terminal app, installed from a
// marketplace, could not connect from https://bos.schmopilot.com —
//
//     WebSocket connection to 'wss://…/__supervisor/services/terminal/ws'
//       failed: HTTP Authentication failed; no valid credentials available
//
// It runs in an iframe sandboxed WITHOUT allow-same-origin, and opened the
// socket from inside it. An opaque-origin document is cross-site to BOS, so
// Chrome leaves the SameSite=Lax `bos_session` cookie off the handshake and
// Bastion refuses it. The fix is `window.__bos.services.connect(id)`: the
// trusted parent frame opens the socket — with the user's cookie — and relays
// it over the broker.
//
// This crosses the boundary the unit test (tests/apps/service-socket-broker.
// test.ts) cannot: a real opaque-origin frame, a real browser cookie policy,
// the Supervisor's real `wsPath` proxy, and a real service. There is no
// Bastion in the rig, so the fixture service reports what Bastion would have
// authenticated on — the handshake's Cookie header — and the test asserts on
// that. The direct socket is opened too, as proof of the premise.
//
//   npm run e2e:rig run -- e2e/service-socket-broker.spec.ts

const ID = "e2e-socket-echo";
const MARKETPLACE_ID = "e2e-socket-marketplace";
const PROBE_COOKIE = { name: "e2e_probe", value: "from-parent" };

// The rig instance's data dir — never the developer's `<cwd>/data`.
const DATA_DIR = suiteDataDir(process.env);
// `wsPath` is routed on the Supervisor's listener alone (rig/env.mjs
// rigOrigins), so the desktop must be loaded from there for this one test.
const SUPERVISOR = process.env.BOS_E2E_SUPERVISOR_URL ?? rigOrigins().supervisor;

// Absolute, because the worker runs from the rig's data dir, where a bare
// require("ws") has no node_modules to resolve against.
const WS_MODULE = createRequire(path.join(process.cwd(), "package.json")).resolve("ws");

/** Echo service: greets each connection with the Cookie header its handshake
 *  arrived with, then echoes every message back. */
const WORKER = `
const { parentPort } = require("node:worker_threads");
if (parentPort) {
  const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)});
  let wss = null;
  parentPort.on("message", (msg) => {
    if (!msg) return;
    if (msg.type === "initialize") {
      wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      wss.on("connection", (ws, req) => {
        ws.send("hello cookie=" + (req.headers.cookie || "(none)"));
        ws.on("message", (data) => ws.send("echo:" + data.toString()));
      });
      wss.once("listening", () => {
        parentPort.postMessage({ type: "initialized" });
        parentPort.postMessage({ type: "bound", port: wss.address().port, host: "127.0.0.1" });
      });
    }
    if (msg.type === "dispose") {
      if (wss) wss.close();
      parentPort.postMessage({ type: "disposed" });
    }
  });
}
`;

const APP_HTML = String.raw`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>E2E Socket App</title></head>
<body style="font:13px/1.5 system-ui;background:#111;color:#eee;padding:12px">
  <div>direct-hello: <b data-testid="direct-hello"></b></div>
  <div>broker-hello: <b data-testid="broker-hello"></b></div>
  <div>broker-echo: <b data-testid="broker-echo"></b></div>
  <div>broker-error: <b data-testid="broker-error"></b></div>
  <div>tab-hello: <b data-testid="tab-hello"></b></div>
<script>
(function () {
  var ID = ${JSON.stringify(ID)};
  var set = function (id, v) {
    var el = document.querySelector('[data-testid="' + id + '"]');
    if (el) el.textContent = String(v);
  };
  var scheme = location.protocol === "https:" ? "wss:" : "ws:";

  // Opened in its own tab (Settings → Services → Open App): no BOS page around
  // it, so no broker. An app of the user's own is same-origin there and could
  // connect itself; this one is a MARKETPLACE app, which the page's own sandbox
  // CSP keeps opaque-origin in a tab too, so this fetch must fail.
  if (!window.__bos) {
    fetch("/api/services/" + ID + "/config").then(function (r) { return r.json(); }).then(function (cfg) {
      var tab = new WebSocket(scheme + "//" + location.host + cfg.wsPath);
      tab.onmessage = function (e) { set("tab-hello", e.data); tab.close(); };
      tab.onerror = function () { set("tab-hello", "error"); };
    }, function (err) { set("tab-hello", "config-failed:" + err.message); });
    return;
  }

  // The premise: the socket opened from INSIDE the sandbox — the code path the
  // Terminal app used — reaches the service without the user's cookie.
  window.__bos.services.getConfig(ID).then(function (cfg) {
    var direct = new WebSocket(scheme + "//" + location.host + cfg.wsPath);
    direct.onmessage = function (e) { set("direct-hello", e.data); direct.close(); };
    direct.onerror = function () { set("direct-hello", "error"); };
  }, function (err) { set("direct-hello", "config-rejected:" + err.message); });

  // The fix: the parent frame opens it.
  try {
    var s = window.__bos.services.connect(ID);
    s.onopen = function () { s.send("ping"); };
    s.onmessage = function (e) {
      if (String(e.data).indexOf("hello ") === 0) set("broker-hello", e.data);
      else set("broker-echo", e.data);
    };
    s.onerror = function (e) { set("broker-error", (e && e.message) || "error"); };
  } catch (err) {
    set("broker-error", "threw:" + ((err && err.message) || err));
  }
})();
</script>
</body>
</html>
`;

function installFixture(): void {
  const itemDir = path.join(DATA_DIR, "marketplace", MARKETPLACE_ID, "items", ID);
  mkdirSync(path.join(itemDir, "app"), { recursive: true });
  mkdirSync(path.join(itemDir, "services"), { recursive: true });
  writeFileSync(path.join(itemDir, "app", "index.html"), APP_HTML, "utf8");
  writeFileSync(
    path.join(itemDir, "app", "app.json"),
    JSON.stringify({ id: ID, name: "E2E Socket App", icon: "Terminal", createdAt: 0, capabilities: ["services:read"] }),
    "utf8",
  );
  writeFileSync(
    path.join(itemDir, "services", "service.json"),
    JSON.stringify({ id: ID, name: ID, version: "1.0.0", entry: "index.js" }),
    "utf8",
  );
  writeFileSync(path.join(itemDir, "services", "index.js"), WORKER, "utf8");
  // 035: installed state is ONE symlink. It resolving under data/marketplace/
  // is what derives origin "marketplace" — and with it the opaque sandbox.
  const link = path.join(DATA_DIR, "system", ID);
  mkdirSync(path.dirname(link), { recursive: true });
  rmSync(link, { force: true, recursive: true });
  symlinkSync(itemDir, link, "dir");
  // 057 FR-005a: a marketplace item's service runs only with the user's
  // consent for the item, which the Marketplace's install dialog records. This
  // fixture installs by hand, so it records it the same way — without it the
  // service is refused ("…runs only with your consent for this item").
  setConsent(true);
}

const OPT_INS = path.join(DATA_DIR, "system", ".method-pack-opt-ins.json");
function setConsent(given: boolean): void {
  const current: string[] = existsSync(OPT_INS) ? JSON.parse(readFileSync(OPT_INS, "utf8")) : [];
  const next = given ? [...new Set([...current, ID])] : current.filter((id) => id !== ID);
  writeFileSync(OPT_INS, JSON.stringify(next, null, 2), "utf8");
}

function removeFixture(): void {
  rmSync(path.join(DATA_DIR, "system", ID), { force: true, recursive: true });
  setConsent(false);
  // This fixture unlinks by hand, not through the one uninstall (which removes
  // the grants), and its runtime state survives an uninstall by design; a
  // re-run must not inherit either.
  rmSync(path.join(DATA_DIR, "system", "config", ID), { force: true, recursive: true });
  rmSync(path.join(DATA_DIR, "marketplace", MARKETPLACE_ID), { force: true, recursive: true });
}

test.describe.configure({ mode: "serial" });

test.describe("Service sockets through the broker", () => {
  test.beforeAll(async ({ request }) => {
    installFixture();
    // The grant is the user's, given as Settings → Apps gives it: the app's
    // declaration alone grants nothing (tests/apps/install-grants.test.ts).
    const granted = await request.put(`/api/apps/${ID}/capabilities`, { data: { capabilities: ["services:read"] } });
    expect(granted.ok(), await granted.text()).toBe(true);
    await expect
      .poll(async () => {
        const { services } = await request.get("/api/services").then((r) => r.json());
        return (services as { id: string }[]).some((s) => s.id === ID);
      }, { timeout: 20_000 })
      .toBe(true);
    const start = await request.post(`/api/services/${ID}`, { data: { action: "start", startupTimeout: 10_000 } });
    expect(start.ok(), await start.text()).toBe(true);
    await expect
      .poll(async () => {
        const cfg = await request.get(`/api/services/${ID}/config`).then((r) => r.json());
        return typeof cfg.runtime?.port === "number" && typeof cfg.wsPath === "string";
      }, { timeout: 20_000 })
      .toBe(true);
  });

  test.afterAll(async ({ request }) => {
    const stop = await request.post(`/api/services/${ID}`, { data: { action: "stop" } });
    if (!stop.ok()) console.warn(`[service-socket-broker] stopping ${ID} returned HTTP ${stop.status()}`);
    removeFixture();
  });

  test("an opaque-origin app's socket to its service carries the user's session cookie", async ({ page, context }) => {
    test.setTimeout(120_000);

    const apps = await page.request.get("/api/apps").then((r) => r.json() as Promise<{ apps: { id: string; origin?: string }[] }>);
    expect(apps.apps.find((a) => a.id === ID)?.origin).toBe("marketplace");
    const caps = await page.request
      .get(`/api/apps/${ID}/capabilities`)
      .then((r) => r.json() as Promise<{ capabilities: string[] }>);
    expect(caps.capabilities).toContain("services:read");

    // Stands in for `bos_session`: same SameSite=Lax policy, on the BOS host.
    await context.addCookies([{ ...PROBE_COOKIE, domain: "localhost", path: "/", sameSite: "Lax" }]);

    await page.goto(`${SUPERVISOR}/`);
    const skip = page.getByRole("button", { name: "Skip" });
    if (await skip.isVisible()) await skip.click();
    await page.getByTestId(`dock-${ID}`).click({ timeout: 30_000 });
    await expect(page.getByTestId(`window-${ID}`)).toBeVisible({ timeout: 20_000 });
    const app = page.frameLocator(`iframe[title="App: ${ID}"]`);

    // Premise: from inside the sandbox the cookie is NOT sent — this is what
    // Bastion turned away in production.
    await expect(app.getByTestId("direct-hello")).toHaveText("hello cookie=(none)", { timeout: 30_000 });

    // Fix: through the broker it is, and the socket works both ways. (The app
    // script has run by now, so an SDK refusal would already be on screen.)
    await expect(app.getByTestId("broker-error")).toHaveText("");
    await expect(app.getByTestId("broker-hello")).toContainText(`${PROBE_COOKIE.name}=${PROBE_COOKIE.value}`, {
      timeout: 30_000,
    });
    await expect(app.getByTestId("broker-echo")).toHaveText("echo:ping", { timeout: 30_000 });
  });

  // REPRODUCTION: the /apps/<id>/ route injects the SDK into every serve of
  // the page — including the ServiceCard's "Open App" tab, which has no BOS
  // page around it. There `window.parent === window`, so each SDK call was
  // posted to the page itself, never answered, and hung: Terminal opened this
  // way sat at "Looking up service…" forever, because it took the broker path
  // whenever `window.__bos` existed.
  //
  // And a MARKETPLACE app's page opened that way ran at BOS's origin — no
  // iframe, so no sandbox attribute — with every /api route and the user's
  // session. The route now sends the opaque-origin sandbox as the page's own
  // CSP (tests/apps/app-page-sandbox.test.ts): in a tab it is still not BOS.
  test("a marketplace app opened in its own tab has no broker, and no way into BOS", async ({ page, context }) => {
    test.setTimeout(60_000);
    await context.addCookies([{ ...PROBE_COOKIE, domain: "localhost", path: "/", sameSite: "Lax" }]);
    await page.goto(`${SUPERVISOR}/apps/${ID}/`);
    expect(await page.evaluate(() => "__bos" in window)).toBe(false);
    expect(await page.evaluate(() => window.origin)).toBe("null");
    await expect(page.getByTestId("tab-hello")).toHaveText(/^config-failed:/, { timeout: 30_000 });
  });
});
