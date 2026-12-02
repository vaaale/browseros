import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "./fixtures";
import type { FrameLocator, Locator, Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// An app opens a window of ITSELF — keyed, reused, with params that arrive as
// an event (spec 069 US1 – US3, FR-001 – FR-012, SC-001, SC-004; design §6a;
// tasks T015).
//
//   npm run e2e:rig run -- e2e/069-app-opens-own-window.spec.ts
//
// The unit suite (tests/apps/window-open.test.ts) drives the SDK, the gate,
// the broker and the store. What only a running BOS can cross is here: a REAL
// opaque-origin frame (a file-marketplace item) whose `window.name` is set by
// IframeApp, a reuse that must NOT reload that frame (its per-document load id
// stays), a reload of the frame that must start with the LATEST params (read
// before its first paint), and the Dock.

const SOURCE = path.join(rigRoot(process.env), "e2e-069-market");
const MARKET = "e2e-069-market";
const ITEM = "e2e-069";

// Each frame shows what it read AT START (before it drew anything), what it
// reads now, every onParams, and a per-document load id: a reload makes a new
// one, a reuse must not.
const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>069</title></head><body>
<script>
  const bos = window.__bos;
  const loadId = Math.random().toString(36).slice(2, 10);
  const start = { key: bos.window.key, params: bos.window.params() };
  const heard = [];
  bos.window.onParams((p) => { heard.push(p); draw(); });
  function draw() {
    const set = (id, v) => { document.querySelector('[data-testid="' + id + '"]').textContent = typeof v === "string" ? v : JSON.stringify(v); };
    set("load", loadId);
    set("start", start);
    set("key", JSON.stringify(bos.window.key));
    set("params", bos.window.params());
    set("heard", heard);
  }
  const answer = (v) => { document.querySelector('[data-testid="answer"]').textContent = JSON.stringify(v); };
  const ask = (req) => bos.window.open(req).then(answer, (e) => answer({ name: e.name, message: e.message }));
  window.addEventListener("DOMContentLoaded", () => {
    draw();
    const on = (id, fn) => { document.querySelector('[data-testid="' + id + '"]').onclick = fn; };
    on("open-1", () => ask({ key: "viewer", params: { n: 1 } }));
    on("open-2", () => ask({ key: "viewer", params: { n: 2 } }));
    on("open-titled", () => ask({ key: "viewer", params: { n: 3 }, title: "E2E 069 — picture" }));
    on("open-other-app", () => ask({ key: "viewer", appId: "files" }));
    on("open-many", async () => { for (const key of ["a", "b", "c", "d", "e"]) await ask({ key }); });
    on("reload", () => location.reload());
    // The buttons are drawn before this runs: say when they answer.
    document.querySelector('[data-testid="ready"]').textContent = "ready";
  });
</script>
<pre data-testid="load"></pre><pre data-testid="start"></pre><pre data-testid="key"></pre><pre data-testid="params"></pre><pre data-testid="heard"></pre>
<button data-testid="open-1">open viewer 1</button><button data-testid="open-2">open viewer 2</button>
<button data-testid="open-titled">open titled</button><button data-testid="open-other-app">name an app</button>
<button data-testid="open-many">open five keys</button><button data-testid="reload">reload</button>
<pre data-testid="answer"></pre><pre data-testid="ready"></pre>
</body></html>`;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });

function writeMarket(): void {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/app/index.html`, APP_HTML);
  // No capabilities: a window of itself needs none (FR-001).
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E 069" }));
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E 069 Market",
      version: "1",
      items: [{ id: ITEM, name: "E2E 069", description: "an app that opens a window of itself", app: { entrypoint: `items/${ITEM}/app`, runtime: "iframe" } }],
    }),
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

// The app's own buttons are pressed with a DOM click inside its frame, not a
// click at page coordinates: under the rig's `next dev`, opening an app makes
// Turbopack rebuild ("[Fast Refresh] rebuilding" … "done", ~100–200 ms), and a
// coordinate click that lands in that window never reaches the out-of-process
// frame — measured: no click event in the frame's document, the frame not
// reloaded, its window unmoved. What is under test is BOS's window machinery,
// not hit-testing; the desktop's own chrome (Dock, title bar, lights) keeps
// real clicks.
const opener = (page: Page): Locator => page.locator(`[data-testid="window-${ITEM}"]:not([data-window-key])`);
const viewer = (page: Page): Locator => page.locator(`[data-testid="window-${ITEM}"][data-window-key="viewer"]`);
const frameIn = (win: Locator): FrameLocator => win.frameLocator("iframe");
const focused = /ring-1/;

async function openApp(page: Page): Promise<FrameLocator> {
  await page.getByTestId(`dock-${ITEM}`).click({ timeout: 20_000 });
  const frame = frameIn(opener(page));
  await expect(frame.getByTestId("ready")).toHaveText("ready", { timeout: 30_000 });
  return frame;
}

test.describe("an app opens a window of itself (069)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await request.post("/api/marketplace", { data: { op: "install-item", id: MARKET, itemId: ITEM } });
    expect(installed.status(), await installed.text()).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("open, reuse without a reload, and a reload that starts with the latest params (US1, US2, SC-001)", async ({ page }) => {
    const app = await openApp(page);
    await expect(app.getByTestId("key"), "the user's window has no key").toHaveText("null");

    // US1: a second window of the same app, in front, that knows its key and params.
    await app.getByTestId("open-1").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ reused: false }));
    await expect(page.locator(`[data-testid="window-${ITEM}"]`)).toHaveCount(2);
    await expect(viewer(page)).toHaveClass(focused);
    await expect(viewer(page)).toHaveAttribute("aria-label", "E2E 069");
    const v = frameIn(viewer(page));
    await expect(v.getByTestId("start")).toHaveText(JSON.stringify({ key: "viewer", params: { n: 1 } }));
    await expect(v.getByTestId("params")).toHaveText(JSON.stringify({ n: 1 }));
    const loadId = await v.getByTestId("load").textContent();
    expect(loadId).toBeTruthy();

    // US2: behind the opener, asked for again — the same window, in front,
    // told its new params WITHOUT a reload.
    await opener(page).click({ position: { x: 200, y: 10 } });
    await expect(opener(page)).toHaveClass(focused);
    await app.getByTestId("open-2").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ reused: true }));
    await expect(page.locator(`[data-testid="window-${ITEM}"]`)).toHaveCount(2);
    await expect(viewer(page)).toHaveClass(focused);
    await expect(v.getByTestId("params")).toHaveText(JSON.stringify({ n: 2 }));
    await expect(v.getByTestId("heard")).toHaveText(JSON.stringify([{ n: 2 }]));
    await expect(v.getByTestId("load"), "the reuse did not reload the frame").toHaveText(loadId!);

    // US2 AS-3: a reload of that frame starts with the params it was given LAST.
    await v.getByTestId("reload").dispatchEvent("click");
    await expect(v.getByTestId("load")).not.toHaveText(loadId!);
    await expect(v.getByTestId("ready")).toHaveText("ready");
    await expect(v.getByTestId("start")).toHaveText(JSON.stringify({ key: "viewer", params: { n: 2 } }));
    await expect(v.getByTestId("params")).toHaveText(JSON.stringify({ n: 2 }));
    await expect(v.getByTestId("heard"), "nothing newer to hear").toHaveText("[]");

    // US2 AS-2: minimised, asked for again — restored and in front. BOS
    // unmounts a minimised window (design Q-7), so its frame starts afresh,
    // with the latest params read at start: nothing is missed.
    await viewer(page).getByRole("button", { name: "Minimize" }).click();
    await expect(viewer(page)).toHaveCount(0);
    await app.getByTestId("open-1").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ reused: true }));
    await expect(viewer(page)).toHaveClass(focused);
    await expect(v.getByTestId("start")).toHaveText(JSON.stringify({ key: "viewer", params: { n: 1 } }));
    await expect(page.locator(`[data-testid="window-${ITEM}"]`)).toHaveCount(2);
  });

  test("the Dock brings forward the app's own window; the keyed window outlives its opener (FR-009, FR-012, Q-1)", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open-1").dispatchEvent("click");
    await expect(viewer(page)).toHaveClass(focused);

    await page.getByTestId(`dock-${ITEM}`).click();
    await expect(opener(page)).toHaveClass(focused);
    await expect(viewer(page)).not.toHaveClass(focused);

    await opener(page).getByRole("button", { name: "Close" }).click();
    await expect(opener(page)).toHaveCount(0);
    await expect(viewer(page)).toBeVisible();
    // With only the keyed window open, the Dock opens the app itself.
    await page.getByTestId(`dock-${ITEM}`).click();
    await expect(opener(page)).toHaveCount(1);
    await expect(opener(page)).toHaveClass(focused);
    await expect(viewer(page)).toHaveCount(1);
  });

  test("refusals by name, nothing opened: an app id, a fifth key, a title without its grant (US3, FR-008, FR-010, SC-004)", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open-other-app").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(
      JSON.stringify({ name: "WindowOpenRefusedError", message: 'window.open: unknown option "appId" (key, params, title, size) — an app opens only windows of itself' }),
    );
    await expect(page.locator(`[data-testid="window-${ITEM}"]`)).toHaveCount(1);
    await expect(page.getByTestId("window-files")).toHaveCount(0);

    await app.getByTestId("open-titled").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toContainText('Capability \\"window:title\\" not granted');
    await expect(page.locator(`[data-testid="window-${ITEM}"]`)).toHaveCount(1);

    await opener(page).click({ position: { x: 200, y: 10 } });
    await app.getByTestId("open-many").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(
      JSON.stringify({ name: "WindowOpenRefusedError", message: "window.open: E2E 069 has 4 windows open by key, the most an app may have (a, b, c, d) — close one first" }),
    );
    await expect(page.locator(`[data-testid="window-${ITEM}"][data-window-key]`)).toHaveCount(4);
  });

  test("with window:title granted, the window opens with the title it asked for (FR-007)", async ({ page, request }) => {
    const granted = await request.put(`/api/apps/${ITEM}/capabilities`, { data: { capabilities: ["window:title"] } });
    expect(granted.status(), await granted.text()).toBe(200);
    try {
      await page.reload();
      const app = await openApp(page);
      await app.getByTestId("open-titled").dispatchEvent("click");
      await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ reused: false }));
      await expect(viewer(page)).toHaveAttribute("aria-label", "E2E 069 — picture");
      await expect(viewer(page).getByText("E2E 069 — picture", { exact: true })).toBeVisible();
    } finally {
      await request.put(`/api/apps/${ITEM}/capabilities`, { data: { capabilities: [] } });
    }
  });
});
