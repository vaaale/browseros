import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "./fixtures";
import type { FrameLocator, Locator, Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// An installed app asks BOS to show the user an A2UI surface, and gets back
// what the user sends (Workflows US24, FR-102 – FR-106; design §34).
//
//   npm run e2e:rig run -- e2e/workflows-ui-surface.spec.ts
//
// The unit suite drives the judge, the broker, the SDK in a frame and the
// catalog's pure parts. What only a running BOS crosses is here: a REAL
// opaque-origin app frame asking, BOS's surface window rendering the catalog
// (markdown text, a VFS image), the user typing into it, Send reading the
// surface's live data model back to the app, a minimise (BOS unmounts a
// minimised window) that must keep what the user typed, and a close that must
// reach the app as SurfaceClosedError.

const SOURCE = path.join(rigRoot(process.env), "e2e-surface-market");
const MARKET = "e2e-surface-market";
const ITEM = "e2e-surface";
const PICTURE = "/Pictures/e2e-surface.svg";

const OPS = (withSend: boolean) => [
  { version: "v0.9", createSurface: { surfaceId: "beats", catalogId: "https://a2ui.org/specification/v0_9/basic_catalog.json" } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "beats",
      components: [
        { id: "root", component: "Column", children: withSend ? ["beat", "comment", "pic", "send"] : ["beat", "comment"] },
        { id: "beat", component: "Text", text: "**Beat 1** — Mara finds the letter." },
        { id: "comment", component: "TextField", label: "Comment on beat 1", value: { path: "/comments/b1" } },
        { id: "pic", component: "Image", url: PICTURE, description: "reference" },
        { id: "send", component: "Button", child: "send-label", action: { event: { name: "submit", context: { from: "send" } } } },
        { id: "send-label", component: "Text", variant: "h5", text: "Send comments" },
      ],
    },
  },
  { version: "v0.9", updateDataModel: { surfaceId: "beats", path: "/", value: { comments: {} } } },
];

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>surface</title></head><body>
<script>
  const answer = (v) => { document.querySelector('[data-testid="answer"]').textContent = JSON.stringify(v); };
  const ask = (req) => window.__bos.surface.open(req).then(answer, (e) => answer({ name: e.name }));
  window.addEventListener("DOMContentLoaded", () => {
    const on = (id, fn) => { document.querySelector('[data-testid="' + id + '"]').onclick = fn; };
    on("open", () => ask({ key: "beats", title: "Review the beats", operations: ${JSON.stringify(OPS(true))} }));
    on("open-bare", () => ask({ key: "bare", operations: ${JSON.stringify(OPS(false))} }));
    document.querySelector('[data-testid="ready"]').textContent = "ready";
  });
</script>
<button data-testid="open">open</button><button data-testid="open-bare">open bare</button>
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
  // No capabilities: showing a surface needs none (FR-102).
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E Surface" }));
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Surface Market",
      version: "1",
      items: [{ id: ITEM, name: "E2E Surface", description: "an app that asks the user through a surface", app: { entrypoint: `items/${ITEM}/app`, runtime: "iframe" } }],
    }),
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

// The app's buttons are pressed with a DOM click inside its frame (see 069's
// note: a coordinate click during the dev rebuild never reaches the frame).
const appWindow = (page: Page): Locator => page.getByTestId(`window-${ITEM}`);
const surface = (page: Page): Locator => page.getByTestId("window-surface");

async function openApp(page: Page): Promise<FrameLocator> {
  await page.getByTestId(`dock-${ITEM}`).click({ timeout: 20_000 });
  const frame = appWindow(page).frameLocator("iframe");
  await expect(frame.getByTestId("ready")).toHaveText("ready", { timeout: 30_000 });
  return frame;
}

test.describe("an app asks the user through a BOS surface window (Workflows US24)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await request.post("/api/marketplace", { data: { op: "install-item", id: MARKET, itemId: ITEM } });
    expect(installed.status(), await installed.text()).toBe(200);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#f80"/></svg>`;
    const wrote = await request.post("/api/fs", { data: { op: "write", path: PICTURE, content: svg } });
    expect(wrote.status(), await wrote.text()).toBe(200);
  });

  test("the surface renders BOS's catalog; what the user typed is what the app gets when they press its Send", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open").dispatchEvent("click");

    const win = surface(page);
    await expect(win).toBeVisible();
    await expect(win).toHaveAttribute("aria-label", "E2E Surface — Review the beats");
    await expect(win.getByText("Asked by E2E Surface")).toBeVisible();
    // Markdown text, and an image from the user's files.
    await expect(win.locator("strong", { hasText: "Beat 1" })).toBeVisible();
    const img = win.getByRole("img", { name: "reference" });
    await expect(img).toHaveAttribute("src", `/api/fs/raw?path=${encodeURIComponent(PICTURE)}`);
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    // The surface has its own Send, so the window adds none.
    await expect(win.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);

    await win.getByLabel("Comment on beat 1").fill("too slow — cut the second read");
    await win.getByRole("button", { name: "Send comments" }).click();

    await expect(surface(page)).toHaveCount(0);
    await expect(app.getByTestId("answer")).toHaveText(
      JSON.stringify({ values: { comments: { b1: "too slow — cut the second read" } }, context: { from: "send" } }),
    );
  });

  test("a minimised surface keeps what the user typed; closing it is the app's SurfaceClosedError", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open").dispatchEvent("click");
    const win = surface(page);
    await win.getByLabel("Comment on beat 1").fill("keep me");

    await win.getByRole("button", { name: "Minimize" }).click();
    await expect(surface(page)).toHaveCount(0); // BOS unmounts a minimised window
    // Asked for again — the same surface comes forward, with the draft.
    await app.getByTestId("open").dispatchEvent("click");
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ name: "SurfaceReplacedError" }));
    await expect(surface(page).getByLabel("Comment on beat 1")).toHaveValue("keep me");

    await surface(page).getByRole("button", { name: "Close" }).click();
    await expect(surface(page)).toHaveCount(0);
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ name: "SurfaceClosedError" }));
  });

  test("a surface with no Send of its own gets one in the window's footer", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open-bare").dispatchEvent("click");
    const win = surface(page);
    await win.getByLabel("Comment on beat 1").fill("fine");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    await expect(app.getByTestId("answer")).toHaveText(JSON.stringify({ values: { comments: { b1: "fine" } }, context: {} }));
  });

  test("when the app's window closes, the surface waits and refuses to send, saying why", async ({ page }) => {
    const app = await openApp(page);
    await app.getByTestId("open-bare").dispatchEvent("click");
    await expect(surface(page)).toBeVisible();
    await appWindow(page).getByRole("button", { name: "Close" }).click();
    await expect(surface(page).getByText("E2E Surface was closed — open this again from E2E Surface to send it")).toBeVisible();
    await expect(surface(page).getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  });
});
