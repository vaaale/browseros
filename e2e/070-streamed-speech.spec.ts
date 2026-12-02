import { installMarketplaceFixture } from "./_fixtures/marketplace";
import { rmSync } from "fs";
import { test, expect, type APIRequestContext, type Frame, type Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";
import { voiceFixture, writeVoiceMarket } from "./_fixtures/voice-engines";

// Streamed speech, across the boundaries a unit test cannot cross (spec 070
// US1 – US5, FR-009 – FR-015, FR-020, SC-001 – SC-004, SC-008; design §5).
//
//   npm run e2e:rig run -- e2e/070-streamed-speech.spec.ts
//
// The unit suite proves each hop alone — the route's NDJSON
// (tests/voice/tts-stream-route.test.ts), the timeline on a fake context
// (audio-timeline.test.ts), the desktop path on a fake fetch
// (desktop-speech-stream.test.ts). Only a real page shows the chain: a REAL
// streamed response through Next, read by the real desktop speaker and played
// by a real AudioContext on its real clock — starting on the first chunk,
// stopped by a real click, settled once on the server.
//
// The engine is the one recording fixture (e2e/_fixtures/voice-engines.ts),
// whose A streams sine-wave PCM a chunk at a time as the test releases it.
// The browser is observed, not instrumented: an init script records every
// AudioBufferSourceNode start and stop, and every `new Audio()`.

// With its sink (C), so its settings panel keeps a Settings tab of its own —
// "E2E Voices", which the settings tests below open (066 FR-020: an item with a
// sink keeps its tab; 066's instance, without one, has none).
const FIXTURE = voiceFixture("e2e-070", rigRoot(process.env), 300);
const { item: ITEM, market: MARKET, source: SOURCE, a: A, b: B } = FIXTURE;

type Recorded = {
  segments: { engine: string; text: string; voice: { id: string } | null; streamed?: true }[];
  settled: { messageId: string; outcome: string; error?: string; conversationId: string }[];
  streams: { text: string; sent: number; aborted: boolean; done: boolean }[];
  sinkPlays: { wav: boolean; durationMs: number }[];
  waiting: number;
};
type AudioLog = {
  starts: { at: number; when: number; now: number; duration: number }[];
  stops: number[];
  audios: number;
  clicks: { at: number; testid: string | null }[];
};

const recorded = async (request: APIRequestContext): Promise<Recorded> => (await request.get(`/api/plugin/${ITEM}/recorded`)).json();
const flags = async (request: APIRequestContext, f: Record<string, unknown>) => expect((await request.post(`/api/plugin/${ITEM}/flags`, { data: f })).ok()).toBe(true);
const release = async (request: APIRequestContext) => expect((await request.post(`/api/plugin/${ITEM}/release`)).ok()).toBe(true);
const create = async (request: APIRequestContext): Promise<string> => ((await (await request.post(`/api/plugin/${ITEM}/create`)).json()) as { id: string }).id;
const script = (text: string) => `@@e2e ${JSON.stringify({ turns: [{ text, deltas: 2, delayMs: 40 }] })}`;
const audioLog = (page: Page): Promise<AudioLog> => page.evaluate(() => (window as unknown as { __audio: AudioLog }).__audio);

/** Recorded in every frame; the desktop's is read. Times are the page's own
 *  performance clock; `when`/`now` are the AudioContext's. */
function recordAudio() {
  const log: AudioLog = { starts: [], stops: [], audios: 0, clicks: [] };
  (window as unknown as { __audio: AudioLog }).__audio = log;
  const proto = AudioBufferSourceNode.prototype;
  const start = proto.start;
  proto.start = function (this: AudioBufferSourceNode, when?: number, ...rest: number[]) {
    log.starts.push({ at: performance.now(), when: when ?? 0, now: this.context.currentTime, duration: this.buffer?.duration ?? 0 });
    return start.call(this, when, ...rest);
  } as typeof proto.start;
  const stop = proto.stop;
  proto.stop = function (this: AudioBufferSourceNode, ...rest: number[]) {
    log.stops.push(performance.now());
    return stop.apply(this, rest as [number?]);
  } as typeof proto.stop;
  const NativeAudio = window.Audio;
  window.Audio = function (...args: ConstructorParameters<typeof Audio>) {
    log.audios++;
    return new NativeAudio(...args);
  } as unknown as typeof Audio;
  addEventListener("click", (e) => log.clicks.push({ at: performance.now(), testid: (e.target as Element | null)?.closest?.("[data-testid]")?.getAttribute("data-testid") ?? null }), true);
}

async function openDesktop(page: Page) {
  await page.addInitScript(recordAudio);
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
}

async function openApp(page: Page): Promise<Frame> {
  await page.getByTestId(`dock-${ITEM}`).click();
  await expect(page.frameLocator(`iframe[title="App: ${ITEM}"]`).getByTestId("ready")).toBeVisible({ timeout: 30_000 });
  const frame = page.frames().find((f) => f.url().includes(`/apps/${ITEM}`));
  if (!frame) throw new Error("the app's frame is not on the page");
  return frame;
}

type AppWindow = {
  speakReply: (c: string, m: string) => Promise<{ runId?: string; claimId?: string | null; error?: string }>;
  setVoice: (c: string, v: unknown) => Promise<unknown>;
};

/** An app conversation in A's voice, its reply asked to be spoken. */
async function speakInA(frame: Frame, request: APIRequestContext, text: string): Promise<string> {
  const conversationId = await create(request);
  await frame.evaluate((c) => (window as unknown as AppWindow).setVoice(c, { engine: "e2e-070-a", id: "v1" }), conversationId);
  const res = await frame.evaluate(([c, m]) => (window as unknown as AppWindow).speakReply(c, m), [conversationId, script(text)] as const);
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  expect(res.claimId, "the server claimed the run for speech").toBeTruthy();
  return conversationId;
}

const outcomes = async (request: APIRequestContext, conversationId: string) =>
  (await recorded(request)).settled.filter((s) => s.conversationId === conversationId).map((s) => (s.error ? `${s.outcome}: ${s.error}` : s.outcome));

test.describe.configure({ mode: "serial" });

test.describe("Streamed speech (070)", () => {
  let previous: { ttsProvider: string; voiceOutput: string };

  test.beforeAll(async ({ request }) => {
    previous = ((await (await request.get("/api/voice")).json()) as { config: typeof previous }).config;
    writeVoiceMarket(FIXTURE);
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
    const granted = await request.put(`/api/apps/${ITEM}/capabilities`, { data: { capabilities: ["assistant", "voice", "fs:read", "fs:write"] } });
    expect(granted.status(), await granted.text()).toBe(200);
  });

  test.beforeEach(async ({ request }) => {
    await request.post(`/api/plugin/${ITEM}/reset`);
    const set = await request.patch("/api/voice", { data: { patch: { ttsProvider: B, voiceOutput: "audio" } } });
    expect(set.ok(), await set.text()).toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    await request.post(`/api/plugin/${ITEM}/reset`);
    await request.patch("/api/voice", { data: { patch: { ttsProvider: previous.ttsProvider, voiceOutput: previous.voiceOutput } } });
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("a streamed reply plays on its first chunk — before the second is released — its chunks abut, and it settles spoken once (US1, SC-001, SC-002)", async ({ page, request }) => {
    await flags(request, { stream: true, hold: true, chunks: 3, chunkMs: 300 });
    await openDesktop(page);
    const frame = await openApp(page);
    const conversationId = await speakInA(frame, request, "Streamed one.");

    await expect.poll(async () => (await recorded(request)).waiting, { timeout: 30_000 }).toBe(1);
    expect((await audioLog(page)).starts, "nothing before the first chunk").toEqual([]);
    await release(request);
    await expect.poll(async () => (await audioLog(page)).starts.length, { timeout: 10_000 }).toBe(1);
    expect((await recorded(request)).streams[0], "only the first chunk exists yet").toMatchObject({ sent: 1, done: false });

    await release(request);
    await expect.poll(async () => (await audioLog(page)).starts.length).toBe(2);
    await release(request);
    await expect.poll(async () => (await audioLog(page)).starts.length).toBe(3);
    const { starts, audios } = await audioLog(page);
    expect(starts[1]!.when, "the second chunk starts where the first ends").toBeCloseTo(starts[0]!.when + starts[0]!.duration, 6);
    expect(starts[2]!.when).toBeCloseTo(starts[1]!.when + starts[1]!.duration, 6);
    expect(starts.every((s) => s.when >= s.now), "never scheduled in the past").toBe(true);
    expect(audios, "no <audio> element on the speech path (FR-009)").toBe(0);

    await expect.poll(() => outcomes(request, conversationId), { timeout: 15_000 }).toEqual(["spoken"]);
    await page.waitForTimeout(1_000);
    expect(await outcomes(request, conversationId), "settled exactly once").toEqual(["spoken"]);
    expect((await recorded(request)).segments.map((s) => `${s.engine}:${s.streamed ? "stream" : "clip"}:${s.text}`)).toEqual(["a:stream:Streamed one."]);
  });

  test("the speaker button mid-stream silences every source within 100 ms, aborts the engine's request, and settles stopped once (US2 AS-1, SC-004)", async ({ page, request }) => {
    await flags(request, { stream: true, hold: true, chunks: 4, chunkMs: 1500 });
    await openDesktop(page);
    await page.getByTestId("dock-chat").click({ timeout: 20_000 });
    await expect(page.getByTestId("voice-speaker-toggle")).toBeVisible({ timeout: 15_000 });
    const frame = await openApp(page);
    const conversationId = await speakInA(frame, request, "Stop me.");
    await expect.poll(async () => (await recorded(request)).waiting, { timeout: 30_000 }).toBe(1);
    await release(request);
    await release(request);
    await expect.poll(async () => (await audioLog(page)).starts.length, { timeout: 10_000 }).toBe(2);

    await page.getByTestId("voice-speaker-toggle").dispatchEvent("click");
    await expect.poll(async () => (await audioLog(page)).stops.length).toBeGreaterThanOrEqual(2);
    const log = await audioLog(page);
    const click = log.clicks.find((c) => c.testid === "voice-speaker-toggle")!;
    expect(click, "the click was seen").toBeTruthy();
    expect(Math.max(...log.stops.slice(0, 2)) - click.at, "silence within 100 ms (FR-013)").toBeLessThanOrEqual(100);

    await expect.poll(async () => (await recorded(request)).streams[0]?.aborted, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => outcomes(request, conversationId), { timeout: 15_000 }).toEqual(["stopped"]);
    await page.waitForTimeout(1_000);
    expect(await outcomes(request, conversationId)).toEqual(["stopped"]);
  });

  test("a stream that breaks after two chunks plays them out, then settles failed with the engine's words, once (US4 AS-1, Q-3)", async ({ page, request }) => {
    await flags(request, { stream: true, chunks: 5, chunkMs: 300, breakAfter: 2 });
    await openDesktop(page);
    const frame = await openApp(page);
    const conversationId = await speakInA(frame, request, "Break me.");
    await expect.poll(() => outcomes(request, conversationId), { timeout: 30_000 }).toEqual(["failed: E2E A's stream broke off after 2 chunks"]);
    const log = await audioLog(page);
    expect(log.starts, "the two chunks that arrived were played").toHaveLength(2);
    expect(log.stops, "…to their end, not cut").toEqual([]);
    await page.waitForTimeout(1_000);
    expect(await outcomes(request, conversationId)).toEqual(["failed: E2E A's stream broke off after 2 chunks"]);
  });

  test("with an audio sink active the segment is a whole clip handed to the sink with its duration — nothing streams, nothing plays here (US5, FR-008)", async ({ page, request }) => {
    await flags(request, { stream: true, sink: true, clipAudio: true });
    await openDesktop(page);
    const frame = await openApp(page);
    const conversationId = await speakInA(frame, request, "To the face.");
    await expect.poll(() => outcomes(request, conversationId), { timeout: 30_000 }).toEqual(["spoken"]);
    const r = await recorded(request);
    expect(r.streams, "the engine was never asked to stream").toEqual([]);
    expect(r.segments.map((s) => `${s.engine}:${s.streamed ? "stream" : "clip"}:${s.text}`)).toEqual(["a:clip:To the face."]);
    expect(r.sinkPlays).toEqual([{ wav: true, durationMs: 300 }]);
    expect((await audioLog(page)).starts, "the sink plays it, the browser does not").toEqual([]);
  });

  test("Settings → Voice's Preview waits behind a reply that is speaking, then streams through the same timeline (US3 AS-2, Q-4)", async ({ page, request }) => {
    expect((await request.patch("/api/voice", { data: { patch: { ttsProvider: A } } })).ok()).toBe(true);
    await flags(request, { stream: true, hold: true, chunks: 2, chunkMs: 300 });
    await openDesktop(page);
    const frame = await openApp(page);
    await speakInA(frame, request, "Reply first.");
    await expect.poll(async () => (await recorded(request)).waiting, { timeout: 30_000 }).toBe(1);
    await release(request);
    await expect.poll(async () => (await audioLog(page)).starts.length, { timeout: 10_000 }).toBe(1);

    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    await win.getByRole("button", { name: "Voice", exact: true }).click();
    await win.getByTestId("voice-preview").click();
    await expect(win.getByTestId("voice-preview")).toHaveText(/Waiting to speak/, { timeout: 15_000 });
    expect((await recorded(request)).streams.map((s) => s.text), "the preview waits its turn: no request of its own yet").toEqual(["Reply first."]);

    await flags(request, { hold: false });
    await release(request);
    await expect.poll(async () => (await recorded(request)).streams.map((s) => s.text), { timeout: 20_000 }).toEqual(["Reply first.", "Hello!", "I am your BOS voice assistant. How can I help you today?"]);
    await expect(win.getByTestId("voice-preview")).toHaveText(/Preview voice/, { timeout: 20_000 });
    const { starts, audios } = await audioLog(page);
    expect(starts.length).toBe(6);
    expect(starts[2]!.when, "the preview starts on the reply's timeline, at its end or later").toBeGreaterThanOrEqual(starts[1]!.when + starts[1]!.duration - 1e-6);
    expect(audios, "Settings has no player of its own (FR-015)").toBe(0);
    expect((await recorded(request)).segments.slice(1).every((s) => s.voice === null), "spoken in the global voice").toBe(true);
  });

  test("an item's settings: changing the Server API clears its Voice in the same save, and the Voice list follows the new API (FR-020, SC-008)", async ({ page, request }) => {
    const ns = `plugin:${ITEM}`;
    expect((await request.patch("/api/config", { data: { namespace: ns, values: { voice: "sglang-voice" } } })).ok()).toBe(true);
    await openDesktop(page);
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    // The item registers a sink, so its panel keeps its own tab (066 FR-020).
    expect((await (await request.get("/api/config")).json()).schemas.find((s: { namespace: string }) => s.namespace === ns)).not.toHaveProperty("drawnIn");
    await win.getByRole("button", { name: "E2E Voices", exact: true }).click();
    const api = win.locator("select:has(option[value='wrapper'])");
    const voice = win.locator("label").filter({ hasText: /^Voice$/ }).locator("xpath=following-sibling::select[1]");
    await expect(voice).toHaveValue("sglang-voice", { timeout: 15_000 });
    await api.selectOption("wrapper");
    await win.getByRole("button", { name: "Save" }).click();
    await expect(win.getByText("Saved.")).toBeVisible();
    await expect(voice, "cleared in the same save").toHaveValue("");
    await expect(voice.locator("option[value='wrapper-voice']"), "the list is the new API's").toHaveCount(1);
    await expect(voice.locator("option[value='sglang-voice']")).toHaveCount(0);
    const { schemas } = (await (await request.get("/api/config")).json()) as { schemas: { namespace: string; values: Record<string, unknown> }[] };
    expect(schemas.find((s) => s.namespace === ns)!.values).toMatchObject({ api: "wrapper", voice: "" });
  });

  // Production, 2026-10-24 (BOS 070, higgs-tts 0.3.0): a config written before
  // 0.3.0 has no Server API — it ran on the wrapper — and 0.3.0's default is
  // sglang-omni. The first FR-020 compared a not-stored API with that default,
  // so saving "sglang-omni" changed nothing and the wrapper's voice stayed;
  // and Settings drew the stale voice as a plain option beside the server's,
  // so it looked available. The test above passed through both: it switched
  // to the NON-default API. This one saves the default, through the real form,
  // and pins what the form actually sends.
  test("an item's settings: a saved voice its server does not list is drawn as not in the list, and saving the API a config never stored clears it (FR-020; production 2026-10-24)", async ({ page, request }) => {
    const ns = `plugin:${ITEM}`;
    // Blank is "not set" to every reader: the shape of a config written before 0.3.0.
    expect((await request.patch("/api/config", { data: { namespace: ns, values: { api: "", voice: "wrapper-voice" } } })).ok()).toBe(true);
    await openDesktop(page);
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    // The item registers a sink, so its panel keeps its own tab (066 FR-020).
    expect((await (await request.get("/api/config")).json()).schemas.find((s: { namespace: string }) => s.namespace === ns)).not.toHaveProperty("drawnIn");
    await win.getByRole("button", { name: "E2E Voices", exact: true }).click();
    const api = win.locator("select:has(option[value='wrapper'])");
    const voice = win.locator("label").filter({ hasText: /^Voice$/ }).locator("xpath=following-sibling::select[1]");
    await expect(voice.locator("option[value='sglang-voice']"), "the server's list has loaded").toHaveCount(1, { timeout: 15_000 });
    await expect(voice).toHaveValue("wrapper-voice");
    const stale = voice.locator("option[value='wrapper-voice']");
    await expect(stale, "drawn as not in the server's list, not as one of its voices").toHaveText("wrapper-voice (not in list)");
    await expect(stale).toBeDisabled();
    await expect(voice).toHaveClass(/amber/);

    await api.selectOption("sglang-omni");
    const sent = page.waitForRequest((r) => r.method() === "PATCH" && new URL(r.url()).pathname === "/api/config");
    await win.getByRole("button", { name: "Save" }).click();
    expect((await sent).postDataJSON(), "the form sends the fields edited on the page").toEqual({ namespace: ns, values: { api: "sglang-omni" } });
    await expect(win.getByText("Saved.")).toBeVisible();
    await expect(voice, "cleared in the same save").toHaveValue("");
    await expect(voice).not.toHaveClass(/amber/);
    await expect(voice.locator("option[value='wrapper-voice']")).toHaveCount(0);

    await voice.selectOption("sglang-voice");
    await win.getByRole("button", { name: "Save" }).click();
    const stored = async () => ((await (await request.get("/api/config")).json()) as { schemas: { namespace: string; values: Record<string, unknown> }[] }).schemas.find((s) => s.namespace === ns)!.values;
    await expect.poll(stored, { timeout: 10_000 }).toMatchObject({ api: "sglang-omni", voice: "sglang-voice" });
  });
});
