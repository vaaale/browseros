import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "fs";
import { test, expect, type Frame, type Page } from "@playwright/test";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";

// An app has BOS record a voice reference, through a real page's microphone
// (spec 067 FR-007, FR-007a, C-3, US5; design ADR-9, ADR-10, §8a; tasks T043).
//
//   npm run e2e:rig run -- e2e/067-app-record.spec.ts
//
// The unit suite proves the rules with a fake recorder
// (tests/voice/app-recording.test.ts), the broker's relay and the error names
// (voice-broker-record.test.ts). Only a real browser has a microphone: Chrome's
// fake device (a beep), granted by its fake permission UI — and, in the last
// test, a browser that DENIES permission prompts. Measured first (one-off,
// 2026-10-22, system Chrome headless): with --deny-permission-prompts
// getUserMedia rejects at once with NotAllowedError; it does not hang.
//
// The fixture is a file-marketplace item (the 066 pattern): an app with
// `voice`, `fs:read`, `fs:write`, and a recording engine that clones.

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const SOURCE = path.join(rigRoot(process.env), "e2e-067-record-market");
const MARKET = "e2e-067-record-market";
const ITEM = "e2e-067-record";
const ENGINE = "e2e-067-rec-engine";
const REF_DIR = "E2E067";

const PLUGIN = `module.exports = function (sdk) {
  const g = globalThis.__e2e067rec ??= { clones: [] };
  sdk.registerVoiceEngine({
    id: ${JSON.stringify(ENGINE)}, displayName: "E2E Recorder",
    voiceParams: [],
    voices: async () => g.clones.map((c) => ({ id: c.id, label: c.id, cloned: true })),
    createVoice: async ({ audio, mimeType, label }) => {
      const head = String.fromCharCode(...audio.slice(0, 4)) + String.fromCharCode(...audio.slice(8, 12));
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      g.clones.push({ id, bytes: audio.length, head, mimeType });
      return { id, label };
    },
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
  });
  sdk.registerRoute(${JSON.stringify(ITEM)}, "GET", "/recorded", async () => Response.json(g));
  return { activate: async () => {} };
};
`;

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Record</title></head><body>
<b data-testid="ready">ready</b>
<script>
  /** What a recording is, summarised for the test: its header, length and loudness. */
  function summary(r) {
    const bytes = new Uint8Array(r.audio);
    const view = new DataView(r.audio);
    let peak = 0;
    for (let i = 44; i + 1 < bytes.length; i += 2) peak = Math.max(peak, Math.abs(view.getInt16(i, true)) / 32768);
    return { head: String.fromCharCode(...bytes.slice(0, 4)) + String.fromCharCode(...bytes.slice(8, 12)), bytes: bytes.length, mimeType: r.mimeType, durationMs: r.durationMs, peak };
  }
  window.record = (maxSeconds) => window.__bos.voice.record({ maxSeconds }).then(
    (r) => { window.lastAudio = r.audio; return summary(r); },
    (e) => ({ errorName: e.name, error: e.message }),
  );
  window.startRecording = (maxSeconds) => { window.pending = window.record(maxSeconds); return true; };
  window.clone = (path) => window.__bos.voice.createVoice({ engine: ${JSON.stringify(ENGINE)}, label: "Recorded One", transcript: "A beep.", audio: { path, bytes: window.lastAudio, mimeType: "audio/wav" } });
</script></body></html>`;

function writeMarket() {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/app/index.html`, APP_HTML);
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E Record", capabilities: ["voice", "fs:read", "fs:write"] }));
  write(`items/${ITEM}/plugin/bos-plugin.json`, JSON.stringify({ id: ITEM, name: ITEM, version: "1.0.0", entry: "index.js" }));
  write(`items/${ITEM}/plugin/index.js`, PLUGIN);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Record Market",
      version: "1",
      items: [{
        id: ITEM,
        name: "E2E Record",
        description: "an app that has BOS record a voice reference, and an engine that clones it",
        app: { entrypoint: `items/${ITEM}/app`, runtime: "iframe" },
        serverPlugin: { entrypoint: `items/${ITEM}/plugin`, version: "1.0.0" },
      }],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

type Summary = { head: string; bytes: number; mimeType: string; durationMs: number; peak: number; errorName?: string; error?: string };
type AppWindow = {
  record: (s: number) => Promise<Summary>;
  startRecording: (s: number) => boolean;
  pending: Promise<Summary>;
  clone: (p: string) => Promise<{ engine: string; id: string; label: string }>;
};

async function openApp(page: Page): Promise<Frame> {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId(`dock-${ITEM}`).click({ timeout: 20_000 });
  await expect(page.frameLocator(`iframe[title="App: ${ITEM}"]`).getByTestId("ready")).toBeVisible({ timeout: 30_000 });
  const frame = page.frames().find((f) => f.url().includes(`/apps/${ITEM}`));
  if (!frame) throw new Error("the app's frame is not on the page");
  return frame;
}

test.describe.configure({ mode: "serial" });

test.describe("An app records a voice reference (067)", () => {
  test.beforeAll(async ({ request }) => {
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
    const granted = await request.put(`/api/apps/${ITEM}/capabilities`, { data: { capabilities: ["voice", "fs:read", "fs:write"] } });
    expect(granted.status(), await granted.text()).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
    rmSync(path.join(suiteDataDir(process.env), "vfs", REF_DIR), { recursive: true, force: true });
  });

  test("record({ maxSeconds: 2 }): the pill names the app while it records; the answer is a ~2 s WAV with sound, and clones (US5 AS-1, FR-007a)", async ({ page, request }) => {
    const frame = await openApp(page);
    await frame.evaluate(() => (window as unknown as AppWindow).startRecording(2));
    const pill = page.getByTestId("app-recording");
    await expect(pill).toBeVisible({ timeout: 10_000 });
    await expect(pill).toContainText("Recording for E2E Record");
    await expect(pill).toHaveAttribute("title", "BOS is recording from your microphone for E2E Record");

    const got = await frame.evaluate(() => (window as unknown as AppWindow).pending);
    expect(got.errorName, got.error).toBeUndefined();
    expect(got).toMatchObject({ head: "RIFFWAVE", mimeType: "audio/wav" });
    expect(got.durationMs).toBeGreaterThanOrEqual(1_900);
    expect(got.durationMs).toBeLessThan(3_000);
    expect(got.peak, "Chrome's fake device beeps").toBeGreaterThan(0.01);
    await expect(pill).toHaveCount(0);

    const made = await frame.evaluate((p) => (window as unknown as AppWindow).clone(p), `/${REF_DIR}/recorded.wav`);
    expect(made).toMatchObject({ engine: ENGINE, id: "recorded-one" });
    const engine = (await (await request.get(`/api/plugin/${ITEM}/recorded`)).json()) as { clones: { bytes: number; head: string; mimeType: string }[] };
    expect(engine.clones.at(-1)).toEqual({ id: "recorded-one", bytes: got.bytes, head: "RIFFWAVE", mimeType: "audio/wav" });
    expect(statSync(path.join(suiteDataDir(process.env), "vfs", REF_DIR, "recorded.wav")).size).toBe(got.bytes);
  });

  test("the pill's Stop ends a 10 s recording early: what was recorded is answered, and the pill is gone (FR-007a)", async ({ page }) => {
    const frame = await openApp(page);
    await frame.evaluate(() => (window as unknown as AppWindow).startRecording(10));
    const pill = page.getByTestId("app-recording");
    await expect(pill).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(1_500);
    await page.getByTestId("app-recording-stop").click();
    const got = await frame.evaluate(() => (window as unknown as AppWindow).pending);
    expect(got.errorName, got.error).toBeUndefined();
    expect(got.durationMs).toBeGreaterThanOrEqual(1_200);
    expect(got.durationMs).toBeLessThan(4_000);
    await expect(pill).toHaveCount(0);
  });

  test("the app's window closing mid-recording ends it: the pill is gone, and the next recording may start", async ({ page }) => {
    const frame = await openApp(page);
    await frame.evaluate(() => (window as unknown as AppWindow).startRecording(10));
    const pill = page.getByTestId("app-recording");
    await expect(pill).toBeVisible({ timeout: 10_000 });
    await page.getByTestId(`window-${ITEM}`).getByLabel("Close").click();
    await expect(pill).toHaveCount(0, { timeout: 5_000 });

    const again = await openApp(page);
    await again.evaluate(() => (window as unknown as AppWindow).startRecording(1));
    const got = await again.evaluate(() => (window as unknown as AppWindow).pending);
    expect(got.errorName, "the slot was freed — not RecordingBusyError").toBeUndefined();
  });

  test("a browser that refuses the microphone: the app's promise rejects with err.name MicrophoneRefusedError (US5 AS-2)", async ({ playwright, baseURL }) => {
    // Its own browser: the file's launch options grant the fake device.
    const browser = await playwright.chromium.launch({ channel: "chrome", args: ["--use-fake-device-for-media-stream", "--deny-permission-prompts"] });
    try {
      const page = await (await browser.newContext({ baseURL })).newPage();
      const frame = await openApp(page);
      const got = await frame.evaluate(() => (window as unknown as AppWindow).record(5));
      expect(got.errorName).toBe("MicrophoneRefusedError");
      expect(got.error).toContain("refused");
      await expect(page.getByTestId("app-recording")).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});
