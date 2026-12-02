import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { test, expect, type Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// Time to first audio THROUGH BOS, against a real sglang-omni server (spec
// 070 SC-001; higgs-tts spec SC-001). Opt-in, never part of a normal run:
//
//   BOS_E2E_LIVE_HIGGS=http://192.168.1.214:8000 \
//   BOS_E2E_HIGGS_MARKETPLACE=/path/to/bos-marketplace-070 \
//   npm run e2e:rig run -- e2e/070-streamed-speech-live.spec.ts
//
// higgs-tts is installed on the rig from the marketplace checkout named (its
// item folder and catalog entry, copied into a market of the rig's own), set to
// the live server, and made the global engine. Settings → Voice's Preview is
// then spoken through the one desktop speaker, and the page measures, on its
// own clock, from the TTS request leaving to the first sample being audible
// (the first AudioBufferSourceNode's start, plus how far ahead it was
// scheduled). The engine makes no voice and deletes nothing.

const LIVE = process.env.BOS_E2E_LIVE_HIGGS;
const MARKETPLACE = process.env.BOS_E2E_HIGGS_MARKETPLACE;
const SOURCE = path.join(rigRoot(process.env), "e2e-070-live-market");
const MARKET = "e2e-070-live-market";
const ITEM = "higgs-tts";

type Timing = { requests: { at: number; body: string }[]; starts: { at: number; when: number; now: number }[] };

function recordTiming() {
  const log: Timing = { requests: [], starts: [] };
  (window as unknown as { __timing: Timing }).__timing = log;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/voice/tts")) log.requests.push({ at: performance.now(), body: String(init?.body ?? "") });
    return nativeFetch(input, init);
  }) as typeof fetch;
  const proto = AudioBufferSourceNode.prototype;
  const start = proto.start;
  proto.start = function (this: AudioBufferSourceNode, when?: number, ...rest: number[]) {
    log.starts.push({ at: performance.now(), when: when ?? 0, now: this.context.currentTime });
    return start.call(this, when, ...rest);
  } as typeof proto.start;
}

function writeMarket() {
  rmSync(SOURCE, { recursive: true, force: true });
  mkdirSync(path.join(SOURCE, "items"), { recursive: true });
  cpSync(path.join(MARKETPLACE!, "items", ITEM), path.join(SOURCE, "items", ITEM), { recursive: true });
  const catalog = JSON.parse(readFileSync(path.join(MARKETPLACE!, "marketplace.json"), "utf8")) as { items: { id: string }[] };
  const entry = catalog.items.find((i) => i.id === ITEM);
  if (!entry) throw new Error(`${MARKETPLACE} lists no ${ITEM}`);
  writeFileSync(path.join(SOURCE, "marketplace.json"), JSON.stringify({ id: MARKET, name: "E2E 070 live", version: "1", items: [entry] }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "higgs-tts from the worktree");
}

async function previewOnce(page: Page): Promise<{ firstAudibleMs: number; requests: number }> {
  await page.evaluate(() => {
    const t = (window as unknown as { __timing: Timing }).__timing;
    t.requests.length = 0;
    t.starts.length = 0;
  });
  const win = page.getByTestId("window-settings");
  await win.getByTestId("voice-preview").click();
  await expect(win.getByTestId("voice-preview")).toHaveText(/Preview voice/, { timeout: 60_000 });
  await expect(win.getByTestId("voice-preview-error")).toHaveCount(0);
  const t = await page.evaluate(() => (window as unknown as { __timing: Timing }).__timing);
  expect(t.starts.length, "audio was scheduled").toBeGreaterThan(0);
  const first = t.starts[0]!;
  const audibleAt = first.at + Math.max(0, first.when - first.now) * 1000;
  return { firstAudibleMs: Math.round(audibleAt - t.requests[0]!.at), requests: t.requests.length };
}

test.describe("Streamed speech against the live sglang-omni server (070 SC-001)", () => {
  test.skip(!LIVE || !MARKETPLACE, "set BOS_E2E_LIVE_HIGGS and BOS_E2E_HIGGS_MARKETPLACE to run against a real sglang-omni server");
  let previous: { ttsProvider: string; voiceOutput: string };

  test.beforeAll(async ({ request }) => {
    previous = ((await (await request.get("/api/voice")).json()) as { config: typeof previous }).config;
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
    const set = await request.patch("/api/config", { data: { namespace: `plugin:${ITEM}`, values: { api: "sglang-omni", serverUrl: LIVE } } });
    expect(set.ok(), await set.text()).toBe(true);
    expect((await request.patch("/api/voice", { data: { patch: { ttsProvider: ITEM, voiceOutput: "audio" } } })).ok()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    await request.patch("/api/voice", { data: { patch: { ttsProvider: previous.ttsProvider, voiceOutput: previous.voiceOutput } } });
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("Settings → Voice's Preview is heard within 500 ms of its request, streamed from the live server", async ({ page }) => {
    test.setTimeout(180_000);
    await page.addInitScript(recordTiming);
    await page.goto("/");
    const skip = page.getByRole("button", { name: "Skip" });
    if (await skip.isVisible()) await skip.click();
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    await win.getByRole("button", { name: "Voice", exact: true }).click();
    await expect(win.getByTestId("voice-preview")).toBeVisible({ timeout: 20_000 });

    const runs = [await previewOnce(page), await previewOnce(page), await previewOnce(page)];
    console.log(`[070 live] time from the TTS request to the first audible sample: ${runs.map((r) => `${r.firstAudibleMs} ms`).join(", ")} (${runs[0]!.requests} segments each)`);
    expect.soft(Math.min(...runs.map((r) => r.firstAudibleMs)), "SC-001: ≤ 500 ms").toBeLessThanOrEqual(500);
  });
});
