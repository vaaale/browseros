import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { mkdirSync, rmSync, statSync, writeFileSync } from "fs";
import { test, expect, type APIRequestContext, type Frame, type Page } from "@playwright/test";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";
import { voiceFixture, writeVoiceMarket } from "./_fixtures/voice-engines";
import { startStubStt, type StubStt } from "./_fixtures/stub-stt";

// A voice per conversation, across the four hops a unit test cannot cross
// together (spec 066 SC-001, US1, US4, US5, C-3; design §9; tasks T027–T028).
//
//   npm run e2e:rig run -- e2e/066-conversation-voices.spec.ts
//
// The unit suite proves each hop alone: the meta write
// (tests/voice/conversation-voice.test.ts), the run start
// (conversation-voice-run.test.ts), the desktop's queue
// (speech-controller.test.ts) and the TTS route (tts-voice-route.test.ts).
// Only a real page shows the chain: a voice set on a conversation reaches the
// ENGINE on every segment of its reply, in a desktop that is speaking another
// conversation in another voice through the same one queue.
//
// Everything is real but the model (the rig's scripted provider) and the
// engines: one item whose plugin registers recording engines —
//   A  takes a voice (speed), lists v1/v2 and its clones, clones, deletes;
//   B  takes none, and is the global engine —
// and whose app asks for speech. The plugin also observes `onSpeechSettled`.

// The one recording-engine fixture (e2e/_fixtures/voice-engines.ts), under
// this spec's own ids. Its A also streams (070) — only when a test switches it
// on, which this spec never does. No sink (C): this item's engines are all
// ordinary ones, so its settings panel has no tab of its own (FR-020); 070's
// instance, with the sink, keeps one.
const FIXTURE = voiceFixture("e2e-066", rigRoot(process.env), 200, { sink: false });
const { source: SOURCE, market: MARKET, item: ITEM, a: A, b: B } = FIXTURE;
const REF_DIR = "E2E066";

const writeMarket = () => writeVoiceMarket(FIXTURE);

type Segment = { engine: "a" | "b"; text: string; voice: { id: string; params?: Record<string, unknown> } | null };
type Recorded = {
  segments: Segment[];
  settled: { messageId: string; outcome: string; error?: string; conversationId: string }[];
  clones: { id: string; bytes: number; mimeType: string; transcript: string }[];
};
const recorded = async (request: APIRequestContext): Promise<Recorded> => (await request.get(`/api/plugin/${ITEM}/recorded`)).json();
const script = (text: string, deltas = 4, delayMs = 80) => `@@e2e ${JSON.stringify({ turns: [{ text, deltas, delayMs }] })}`;
const create = async (request: APIRequestContext): Promise<string> => ((await (await request.post(`/api/plugin/${ITEM}/create`)).json()) as { id: string }).id;
/** A segment as the test compares it: which engine, what text, in which voice. */
const brief = (s: Segment) => `${s.engine}:${s.voice ? s.voice.id + (s.voice.params?.speed !== undefined ? `@${s.voice.params.speed}` : "") : "-"}:${s.text}`;

async function openApp(page: Page): Promise<Frame> {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId(`dock-${ITEM}`).click();
  await expect(page.frameLocator(`iframe[title="App: ${ITEM}"]`).getByTestId("ready")).toBeVisible({ timeout: 30_000 });
  const frame = page.frames().find((f) => f.url().includes(`/apps/${ITEM}`));
  if (!frame) throw new Error("the app's frame is not on the page");
  return frame;
}

type AppWindow = {
  speakReply: (c: string, m: string) => Promise<{ runId?: string; claimId?: string | null; voice?: unknown; error?: string }>;
  setVoice: (c: string, v: unknown) => Promise<unknown>;
  listVoices: (e?: string) => Promise<{ engine: string; voices?: { id: string; label: string; cloned?: true; reference?: string }[] }[]>;
  createVoice: (o: unknown) => Promise<{ engine: string; id: string; label: string }>;
  preview: (v: unknown, t: string) => Promise<{ ok?: true; error?: string }>;
  openSettings: (link: unknown) => Promise<{ ok?: true; error?: string }>;
  states: { speaking: boolean; error?: string; voiceFailure?: true }[];
};

async function speakFromApp(frame: Frame, conversationId: string, message: string) {
  const res = await frame.evaluate(([c, m]) => (window as unknown as AppWindow).speakReply(c, m), [conversationId, message] as const);
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  expect(res.claimId, "the server claimed the run for speech").toBeTruthy();
  return res;
}

async function newAssistantChat(page: Page) {
  await page.getByTestId("dock-chat").click({ timeout: 20_000 });
  const chat = page.getByTestId("window-chat");
  await expect(chat.getByTestId("chat-textarea")).toBeVisible({ timeout: 15_000 });
  await page.getByTitle(/New .*conversation/i).first().click();
  return chat;
}

async function send(page: Page, message: string) {
  const chat = page.getByTestId("window-chat");
  await chat.getByTestId("chat-textarea").fill(message);
  await chat.getByTestId("chat-textarea").press("Enter");
}

test.describe.configure({ mode: "serial" });

test.describe("A voice per conversation (066)", () => {
  let previous: { ttsProvider: string; voiceOutput: string; sttUrl: string };
  /** The conversation the clone is given — used again by the Settings test. */
  let cloned: string;

  test.beforeAll(async ({ request }) => {
    previous = ((await (await request.get("/api/voice")).json()) as { config: typeof previous }).config;
    writeMarket();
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
    await request.patch("/api/voice", { data: { patch: { ttsProvider: previous.ttsProvider, voiceOutput: previous.voiceOutput, sttUrl: previous.sttUrl } } });
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
    rmSync(path.join(suiteDataDir(process.env), "vfs", REF_DIR), { recursive: true, force: true });
  });

  test("two app conversations, one with A's v1 and one with none, are each spoken in their own voice, in turn (SC-001, US1)", async ({ page, request }) => {
    const frame = await openApp(page);
    const [withVoice, without] = [await create(request), await create(request)];
    const set = await frame.evaluate((c) => (window as unknown as AppWindow).setVoice(c, { engine: "e2e-066-a", id: "v1" }), withVoice);
    expect(set).toMatchObject({ engine: A, id: "v1", label: "A one", engineLabel: "E2E A" });

    const first = await speakFromApp(frame, withVoice, script("One. Two three. Four five."));
    expect(first.voice).toMatchObject({ engine: A, id: "v1" });
    await speakFromApp(frame, without, script("Six. Seven eight."));

    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual([
      "a:v1:One.",
      "a:v1:Two three. Four five.",
      "b:-:Six.",
      "b:-:Seven eight.",
    ]);
    await expect.poll(async () => (await recorded(request)).settled.map((s) => s.outcome), { timeout: 10_000 }).toEqual(["spoken", "spoken"]);
  });

  test("the Assistant: a voice picked in Voice options speaks that chat in it; another chat is spoken by the global engine (US5)", async ({ page, request }) => {
    await page.goto("/");
    const skip = page.getByRole("button", { name: "Skip" });
    if (await skip.isVisible()) await skip.click();
    const chat = await newAssistantChat(page);
    await chat.getByRole("button", { name: "Voice options" }).click();
    const picker = chat.getByTestId("conversation-voice-select");
    await expect(picker.locator("option", { hasText: "A two" })).toHaveCount(1, { timeout: 15_000 });
    const chosen = page.waitForResponse((r) => r.url().endsWith("/voice") && r.request().method() === "PUT");
    await picker.selectOption({ label: "A two" });
    expect((await chosen).status()).toBe(200);
    const sped = page.waitForResponse((r) => r.url().endsWith("/voice") && r.request().method() === "PUT" && (r.request().postData() ?? "").includes("1.1"));
    await chat.getByTestId("conversation-voice-param-speed").fill("1.1");
    expect((await sped).status()).toBe(200);
    await expect(chat.getByText("Spoken by E2E A in this chat only")).toBeVisible();

    await send(page, script("Alpha. Beta gamma."));
    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual(["a:v2@1.1:Alpha.", "a:v2@1.1:Beta gamma."]);

    await request.post(`/api/plugin/${ITEM}/reset`);
    await page.getByTitle(/New .*conversation/i).first().click();
    await send(page, script("Delta. Epsilon zeta."));
    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual(["b:-:Delta.", "b:-:Epsilon zeta."]);
  });

  test("an app previews a voice through the desktop speaker, in that voice — with voice output off too (FR-015, amended 2026-10-24)", async ({ page, request }) => {
    const frame = await openApp(page);
    const heard = await frame.evaluate(() => (window as unknown as AppWindow).preview({ engine: "e2e-066-a", id: "v1", params: { speed: 1.2 } }, "Hear me."));
    expect(heard).toEqual({ ok: true });
    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual(["a:v1@1.2:Hear me."]);

    await request.post(`/api/plugin/${ITEM}/reset`);
    const off = await request.patch("/api/voice", { data: { patch: { voiceOutput: "off" } } });
    expect(off.ok(), await off.text()).toBeTruthy();
    // The switch decides whether conversations are spoken; a voice the user
    // asked to hear is spoken anyway.
    const stillHeard = await frame.evaluate(() => (window as unknown as AppWindow).preview({ engine: "e2e-066-a", id: "v1" }, "Still me."));
    expect(stillHeard).toEqual({ ok: true });
    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual(["a:v1:Still me."]);
  });

  test("a voice cloned from a VFS file the test wrote lists, and speaks a conversation (US4 AS-1); from bytes, they are saved there first (AS-2)", async ({ page, request }) => {
    const refDir = path.join(suiteDataDir(process.env), "vfs", REF_DIR);
    mkdirSync(refDir, { recursive: true });
    writeFileSync(path.join(refDir, "ref.wav"), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(2044, 1)]));
    const frame = await openApp(page);

    const made = await frame.evaluate(() => (window as unknown as AppWindow).createVoice({ engine: "e2e-066-a", label: "Clone One", transcript: "One two three.", audio: { path: "/E2E066/ref.wav" } }));
    expect(made).toEqual({ engine: A, id: "clone-one", label: "Clone One" });
    expect((await recorded(request)).clones.at(-1)).toEqual({ id: "clone-one", bytes: 2048, mimeType: "audio/wav", transcript: "One two three." });
    const [listedA] = await frame.evaluate(() => (window as unknown as AppWindow).listVoices("e2e-066-a"));
    expect(listedA.voices?.find((v) => v.id === "clone-one")).toMatchObject({ label: "Clone One", cloned: true, reference: "/E2E066/ref.wav" });

    cloned = await create(request);
    await frame.evaluate((c) => (window as unknown as AppWindow).setVoice(c, { engine: "e2e-066-a", id: "clone-one" }), cloned);
    await speakFromApp(frame, cloned, script("Cloned speech."));
    await expect.poll(async () => (await recorded(request)).segments.map(brief), { timeout: 30_000 }).toEqual(["a:clone-one:Cloned speech."]);

    const fromBytes = await frame.evaluate(() => {
      const w = window as unknown as AppWindow & { bytes: (n: number) => ArrayBuffer };
      return w.createVoice({ engine: "e2e-066-a", label: "Bytes Voice", transcript: "Hello.", audio: { path: "/E2E066/bytes.wav", bytes: w.bytes(512), mimeType: "audio/wav" } });
    });
    expect(fromBytes.id).toBe("bytes-voice");
    expect(statSync(path.join(refDir, "bytes.wav")).size, "the bytes were saved to the VFS path").toBe(512);
  });

  test("Settings → Voice lists A's voices with the clone's path and use, and Delete confirms with the count; that conversation then fails named (T028, C-9)", async ({ page, request }) => {
    expect(cloned, "the clone test ran first").toBeTruthy();
    const set = await request.patch("/api/voice", { data: { patch: { ttsProvider: A } } });
    expect(set.ok()).toBeTruthy();
    await page.goto("/");
    const skip = page.getByRole("button", { name: "Skip" });
    if (await skip.isVisible()) await skip.click();
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    await win.getByRole("button", { name: "Voice", exact: true }).click();

    const section = win.getByTestId("voices-section");
    const row = section.locator('[data-testid="voice-row"][data-voice-id="clone-one"]');
    await expect(row).toContainText("Clone One", { timeout: 15_000 });
    await expect(row).toContainText("cloned · /E2E066/ref.wav");
    await expect(row.getByTestId("voice-usage")).toHaveText("1 conversation");
    await expect(section.locator('[data-testid="voice-row"][data-voice-id="v1"]').getByTestId("voice-delete"), "a stock voice offers no Delete").toHaveCount(0);

    await row.getByTestId("voice-delete").click();
    await expect(row.getByTestId("voice-delete-confirm-text")).toContainText("1 conversation uses it");
    await row.getByTestId("voice-delete-confirm").click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });

    const frame = await openApp(page);
    await speakFromApp(frame, cloned, script("Gone voice."));
    await expect.poll(async () => (await recorded(request)).settled.map((s) => [s.outcome, s.error]), { timeout: 20_000 }).toEqual([
      ["failed", expect.stringContaining('E2E A has no voice "clone-one"')],
    ]);
    expect((await recorded(request)).segments).toEqual([]);
  });

  test("Settings lists no tab for an item whose engines are all ordinary ones; Voice draws its panel, and a link to the old tab opens Voice (FR-020, SC-005)", async ({ page, request }) => {
    const { schemas } = (await (await request.get("/api/config")).json()) as { schemas: { namespace: string; drawnIn?: string }[] };
    expect(schemas.find((s) => s.namespace === `plugin:${ITEM}`), "the panel is still listed — Voice reads and saves it").toMatchObject({ drawnIn: "voice" });
    const set = await request.patch("/api/voice", { data: { patch: { ttsProvider: A } } });
    expect(set.ok()).toBeTruthy();

    const frame = await openApp(page);
    expect(await frame.evaluate((tab) => (window as unknown as AppWindow).openSettings({ tab }), `plugin:${ITEM}`)).toEqual({ ok: true });
    const win = page.getByTestId("window-settings");
    await expect(win.getByRole("heading", { name: "Voice", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(win.getByRole("button", { name: "E2E Voices", exact: true }), "no tab of its own").toHaveCount(0);
    await expect(win.getByTestId("voice-engine-settings").getByText("Server API", { exact: true })).toBeVisible({ timeout: 15_000 });
  });

  test("Clone a voice in Settings → Voice: an upload is transcribed into an empty transcript; typed text is kept; a failure is shown and Clone still works; with no STT URL nothing is asked (FR-016, SC-004)", async ({ page, request }) => {
    const stt: StubStt = await startStubStt();
    const taken: string[] = [];
    try {
      const set = await request.patch("/api/voice", { data: { patch: { ttsProvider: A, sttUrl: stt.url } } });
      expect(set.ok(), await set.text()).toBeTruthy();
      await page.goto("/");
      const skip = page.getByRole("button", { name: "Skip" });
      if (await skip.isVisible()) await skip.click();
      await page.getByTestId("dock-settings").click();
      const win = page.getByTestId("window-settings");
      await win.getByRole("button", { name: "Voice", exact: true }).click();
      await win.getByTestId("clone-voice-open").click({ timeout: 15_000 });
      const transcript = page.getByTestId("clone-voice-transcript");
      // What the page asks BOS's STT route — the browser's own record.
      const asked: string[] = [];
      page.on("request", (r) => {
        if (r.url().endsWith("/api/voice/stt")) asked.push(r.url());
      });
      const upload = (name: string) => {
        taken.push(name);
        return page.getByTestId("clone-voice-upload").setInputFiles({ name, mimeType: "audio/wav", buffer: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(1020, 3)]) });
      };

      // An empty transcript: Transcribing… while the server holds the request, then its text.
      stt.hold();
      await upload("e2e-066-take-1.wav");
      await expect(page.getByTestId("clone-voice-transcribing")).toHaveText("Transcribing…");
      await expect(transcript).toHaveAttribute("placeholder", "Transcribing…");
      stt.release({ text: "The ferry won't run in this." });
      await expect(transcript).toHaveValue("The ferry won't run in this.");
      await expect(page.getByTestId("clone-voice-transcribing")).toHaveCount(0);

      // Another recording re-transcribes a field that holds a transcription…
      stt.release({ text: "Mind the fourth step." });
      await upload("e2e-066-take-2.wav");
      await expect(transcript).toHaveValue("Mind the fourth step.");
      expect(asked, "the page asked once per recording").toHaveLength(2);
      expect(stt.count(), `the server was asked ${stt.count()} times for the page's ${asked.length}`).toBe(2);

      // …but never the user's own typing — nothing is even asked. The pick
      // is decided in the same task that draws the chosen file, and a
      // round trip to the page delivers any request it made before it.
      await transcript.fill("My own words.");
      await upload("e2e-066-take-3.wav");
      await expect(page.getByText(/e2e-066-take-3\.wav — saved to this path/)).toBeVisible();
      await page.evaluate(() => 0);
      await expect(transcript).toHaveValue("My own words.");
      expect(asked, "no transcription is asked for a field the user typed").toHaveLength(2);

      // A failure is shown under the field; the field stays editable and Clone works.
      await transcript.fill("");
      stt.release({ status: 500, body: "model not loaded" });
      await upload("e2e-066-take-4.wav");
      await expect(page.getByTestId("clone-voice-transcribe-error")).toContainText("model not loaded");
      await transcript.fill("Typed after the failure.");
      await page.getByTestId("clone-voice-name").fill("Settings Take");
      await page.getByTestId("clone-voice-submit").click();
      await expect(page.getByTestId("clone-voice-transcript")).toHaveCount(0, { timeout: 15_000 });
      expect((await recorded(request)).clones.at(-1)).toMatchObject({ id: "settings-take", transcript: "Typed after the failure." });

      // No STT URL: nothing is asked, and nothing is shown.
      const off = await request.patch("/api/voice", { data: { patch: { sttUrl: "" } } });
      expect(off.ok()).toBeTruthy();
      await win.getByTestId("clone-voice-open").click();
      const refused = page.waitForResponse((r) => r.url().endsWith("/api/voice/stt"));
      await upload("e2e-066-take-5.wav");
      expect((await refused).status(), "refused as not configured").toBe(503);
      await expect(page.getByTestId("clone-voice-transcribe-error")).toHaveCount(0);
      await expect(page.getByTestId("clone-voice-transcribing")).toHaveCount(0);
      await expect(transcript).toHaveValue("");
      expect(stt.count()).toBe(3);
    } finally {
      await stt.close();
      await request.patch("/api/voice", { data: { patch: { sttUrl: previous.sttUrl } } });
      for (const name of taken) rmSync(path.join(suiteDataDir(process.env), "vfs", "Voices", name), { force: true });
    }
  });

  test("with A gone, its conversation is not spoken in any other voice — the failure names the voice and the engine (C-3, FR-004b)", async ({ page, request }) => {
    const frame = await openApp(page);
    const conversationId = await create(request);
    await frame.evaluate((c) => (window as unknown as AppWindow).setVoice(c, { engine: "e2e-066-a", id: "v1" }), conversationId);
    expect((await request.post(`/api/plugin/${ITEM}/unregister-a`)).ok()).toBeTruthy();

    await speakFromApp(frame, conversationId, script("Nobody chose this voice."));
    const named = "this conversation's voice “A one” is a E2E A voice, and E2E A is not installed";
    await expect.poll(async () => (await recorded(request)).settled.map((s) => [s.outcome, s.error]), { timeout: 20_000 }).toEqual([["failed", named]]);
    expect((await recorded(request)).segments, "nothing reached the global engine").toEqual([]);
    await expect.poll(async () => (await frame.evaluate(() => (window as unknown as AppWindow).states)).some((s) => s.voiceFailure && s.error === named)).toBe(true);
  });
});
