import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect, type APIRequestContext, type Frame, type Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// Voice for apps, at the boundaries a unit test cannot cross (spec 061 SC-001
// – SC-003, C-4; tasks T021).
//
//   npm run e2e:rig run -- e2e/061-app-voice.spec.ts
//
// The unit suite proves the parts: the controller's ordering and settlement
// (tests/voice/speech-controller.test.ts), the server's claims in every ending
// (tests/voice/speech-claims.test.ts), the broker's hold
// (tests/apps/broker-speech.test.ts). Three things only a real page can show:
//   - speech outlives the app WINDOW that asked for it (the broker used to be
//     disposed 500 ms after the last window closed, and useVoice's teardown
//     stopped speech when a chat window closed);
//   - two speakers asking at once are heard in order, never interleaved;
//   - a closed PAGE — nothing left to report — still settles its messages,
//     because the lease lapses on the server.
//
// Everything is real but the model (the rig's scripted provider) and the
// engine: a stub voice engine installed as an item, which records every
// segment it is asked to speak and answers with a duration the desktop waits
// out — exactly what a plugin engine or an audio sink does. The same item's
// app asks for speech, and its plugin observes `onSpeechSettled`.

const SOURCE = path.join(rigRoot(process.env), "e2e-061-voice-market");
const MARKET = "e2e-061-voice-market";
const ITEM = "e2e-061-voice";
const SEGMENT_MS = 300;

const PLUGIN = `module.exports = function (sdk) {
  const id = ${JSON.stringify(ITEM)};
  const g = globalThis.__e2e061 ??= { segments: [], settled: [] };
  sdk.registerVoiceEngine({
    id, displayName: "E2E Recorder",
    cues: [{ name: "laughter", kind: "positional" }],
    speak: async (text, _cfg, _session, cues) => {
      g.segments.push({ text, cues: cues ?? null, at: Date.now() });
      return { durationMs: ${SEGMENT_MS} };
    },
    interrupt: async () => {},
  });
  sdk.registerRoute(id, "GET", "/recorded", async () => Response.json(g));
  sdk.registerRoute(id, "POST", "/reset", async () => { g.segments = []; g.settled = []; return Response.json({ ok: true }); });
  return { activate: async () => {
    sdk.registerHooks({ id: "speech", scope: { owners: ["self"] }, hooks: {
      onSpeechSettled: async (s, ctx) => { g.settled.push({ ...s, conversationId: ctx.conversationId }); },
    } });
  } };
};
`;

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Voice</title></head><body>
<b data-testid="ready">ready</b>
<script>
  window.states = [];
  window.__bos.voice.onState((s) => window.states.push(s));
  window.speakReply = (conversationId, message) =>
    window.__bos.assistant.startRun({ conversationId, agentId: "assistant", message, speak: true });
  window.setOutput = (mode) => window.__bos.voice.setOutput(mode);
  window.replay = (conversationId, messageId) => window.__bos.voice.speak({ conversationId, messageId });
</script></body></html>`;

function writeMarket() {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/app/index.html`, APP_HTML);
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E Voice", capabilities: ["assistant", "voice"] }));
  write(`items/${ITEM}/plugin/bos-plugin.json`, JSON.stringify({ id: ITEM, name: ITEM, version: "1.0.0", entry: "index.js" }));
  write(`items/${ITEM}/plugin/index.js`, PLUGIN);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Voice Market",
      version: "1",
      items: [{
        id: ITEM,
        name: "E2E Voice",
        description: "a recording voice engine and an app that speaks",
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

type Recorded = {
  segments: { text: string; cues: { delivery: string[]; marks: { at: number; name: string }[] } | null; at: number }[];
  settled: { messageId: string; outcome: string; error?: string; conversationId: string }[];
};
const recorded = async (request: APIRequestContext): Promise<Recorded> => (await request.get(`/api/plugin/${ITEM}/recorded`)).json();
const spokenText = (r: Recorded) => r.segments.map((s) => s.text).join(" ");
const script = (text: string, deltas = 6, delayMs = 120) => `@@e2e ${JSON.stringify({ turns: [{ text, deltas, delayMs }] })}`;
const newConversation = () => `app.${ITEM}.${crypto.randomUUID()}`;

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

async function speakFromApp(frame: Frame, conversationId: string, message: string) {
  const res = (await frame.evaluate(([c, m]) => (window as unknown as { speakReply: (c: string, m: string) => Promise<unknown> }).speakReply(c, m), [conversationId, message] as const)) as { runId?: string; claimId?: string | null; error?: string };
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  expect(res.claimId, "the server claimed the run for speech").toBeTruthy();
  return res;
}

async function assistantSays(page: Page, message: string) {
  await page.getByTestId("dock-chat").click({ timeout: 20_000 });
  const chat = page.getByTestId("window-chat");
  await expect(chat.getByTestId("chat-textarea")).toBeVisible({ timeout: 15_000 });
  await page.getByTitle(/New .*conversation/i).first().click();
  await chat.getByTestId("chat-textarea").fill(message);
  await chat.getByTestId("chat-send-button").click();
}

test.describe.configure({ mode: "serial" });

test.describe("Voice for apps (061)", () => {
  let previous: { ttsProvider: string; voiceOutput: string };

  test.beforeAll(async ({ request }) => {
    previous = ((await (await request.get("/api/voice")).json()) as { config: typeof previous }).config;
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
    const granted = await request.put(`/api/apps/${ITEM}/capabilities`, { data: { capabilities: ["assistant", "voice"] } });
    expect(granted.status(), await granted.text()).toBe(200);
  });

  test.beforeEach(async ({ request }) => {
    await request.post(`/api/plugin/${ITEM}/reset`);
    const set = await request.patch("/api/voice", { data: { patch: { ttsProvider: ITEM, voiceOutput: "audio" } } });
    expect(set.ok(), await set.text()).toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    await request.patch("/api/voice", { data: { patch: { ttsProvider: previous.ttsProvider, voiceOutput: previous.voiceOutput } } });
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("an app's reply is spoken with its cues, and goes on after the app's window is closed (SC-001)", async ({ page, request }) => {
    const frame = await openApp(page);
    const conversationId = newConversation();
    // Still STREAMING when the window closes (~5 s of deltas): a speaker fed by
    // a broker that went with the window would hear the rest of it never.
    await speakFromApp(frame, conversationId, script("[[laughter]] One. Two. Three. Four. Five. Six.", 20, 250));
    await expect.poll(async () => (await recorded(request)).segments.length, { timeout: 15_000 }).toBeGreaterThan(0);

    await page.getByTestId(`window-${ITEM}`).getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId(`window-${ITEM}`)).toHaveCount(0);

    await expect.poll(async () => spokenText(await recorded(request)), { timeout: 20_000 }).toBe("One. Two. Three. Four. Five. Six.");
    const r = await recorded(request);
    expect(r.segments[0].cues?.marks).toEqual([{ at: 0, name: "laughter" }]);
    await expect.poll(async () => (await recorded(request)).settled.map((s) => s.outcome), { timeout: 10_000 }).toEqual(["spoken"]);
    expect((await recorded(request)).settled[0].conversationId).toBe(conversationId);
  });

  test("the Assistant and an app asking at once are heard in the order they asked, never interleaved (SC-002)", async ({ page, request }) => {
    const frame = await openApp(page);
    await assistantSays(page, script("Assistant one. Assistant two. Assistant three. Assistant four.", 8, 150));
    await expect.poll(async () => (await recorded(request)).segments.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await speakFromApp(frame, newConversation(), script("App one. App two.", 2, 50));

    await expect.poll(async () => (await recorded(request)).segments.filter((s) => s.text.includes("App")).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => spokenText(await recorded(request)), { timeout: 20_000 }).toBe(
      "Assistant one. Assistant two. Assistant three. Assistant four. App one. App two.",
    );
  });

  test("a page closed mid-speech still settles its unspoken messages, when the lease lapses (SC-003)", async ({ browser, request }) => {
    const page = await (await browser.newContext()).newPage();
    const frame = await openApp(page);
    const sentences = Array.from({ length: 30 }, (_, i) => `Sentence ${i + 1}.`).join(" ");
    await speakFromApp(frame, newConversation(), script(sentences, 10, 50));
    await expect.poll(async () => (await recorded(request)).segments.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.context().close();

    // Nothing is left to report: the server's lease (12 s) is the end.
    await expect
      .poll(async () => (await recorded(request)).settled.map((s) => [s.outcome, s.error]), { timeout: 30_000, intervals: [1000] })
      .toEqual([["stopped", "speech ended: the desktop went away"]]);
  });

  test("a finished reply is spoken again on voice.speak — the same words and cues, no claim, whatever the switch (FR-018 – FR-020)", async ({ page, request }) => {
    const frame = await openApp(page);
    const conversationId = newConversation();
    await speakFromApp(frame, conversationId, script("[[laughter]] Once more, with feeling.", 4, 60));
    await expect.poll(async () => (await recorded(request)).settled.map((s) => s.outcome), { timeout: 20_000 }).toEqual(["spoken"]);
    const first = await recorded(request);
    const messageId = first.settled[0].messageId;
    await request.post(`/api/plugin/${ITEM}/reset`);

    // Off: the switch is about conversations being spoken as they are written;
    // a replay is the user asking to hear one (FR-020).
    expect(await frame.evaluate(() => (window as unknown as { setOutput: (m: string) => Promise<string> }).setOutput("off"))).toBe("off");
    expect(await frame.evaluate(([c, m]) => (window as unknown as { replay: (c: string, m: string) => Promise<unknown> }).replay(c, m), [conversationId, messageId] as const)).toEqual({ ok: true });
    await expect.poll(async () => spokenText(await recorded(request)), { timeout: 20_000 }).toBe(spokenText(first));
    const again = await recorded(request);
    expect(again.segments[0].cues?.marks, "the cues its run separated from it, stored and spoken again").toEqual(first.segments[0].cues?.marks);
    await page.waitForTimeout(SEGMENT_MS * 3);
    expect((await recorded(request)).settled, "a replay is not a run: nothing settles").toEqual([]);

    const refused = await frame.evaluate(
      ([c]) => (window as unknown as { replay: (c: string, m: string) => Promise<unknown> }).replay(c, "no-such-message").then(() => null, (e: Error) => e.message),
      [conversationId] as const,
    );
    expect(refused).toBe(`no message no-such-message in conversation ${conversationId}`);
  });

  test("switching between a reply's versions speaks nothing — not even right after a spoken regenerate (064 FR-008)", async ({ page, request }) => {
    // Here, not in e2e/064: it needs this file's recording engine and its
    // global voice settings, which a second file running in parallel would race.
    await page.goto("/");
    await assistantSays(page, `@@e2e ${JSON.stringify({ turns: [{ text: "Rain falls on the roof.", tagRun: true }] })}`);
    const chat = page.getByTestId("window-chat");
    const reply = chat.getByTestId("assistant-message").last();
    await expect(reply).toContainText("Rain falls on the roof.", { timeout: 30_000 });
    await expect.poll(async () => spokenText(await recorded(request)), { timeout: 20_000 }).toContain("Rain falls on the roof.");
    const firstTag = /\[(run-[^\]]+)\]/.exec(await reply.innerText())?.[1];
    expect(firstTag, "the scripted reply names its run").toBeTruthy();
    await request.post(`/api/plugin/${ITEM}/reset`);

    const regenerateButton = reply.getByRole("button", { name: "Regenerate response" });
    await regenerateButton.focus();
    await regenerateButton.press("Enter");
    await expect(chat.getByTestId("reply-versions-count")).toHaveText("2 / 2", { timeout: 30_000 });
    const previous = chat.getByRole("button", { name: "Previous version" });
    // The moment the regenerate has ended — its audio may well still be playing.
    await expect(previous).toBeEnabled({ timeout: 30_000 });
    await previous.focus();
    await previous.press("Enter");
    await expect(chat.getByTestId("reply-versions-count")).toHaveText("1 / 2");
    await expect(chat.getByTestId("assistant-message").last()).toContainText(firstTag!);

    await page.waitForTimeout(SEGMENT_MS * 8);
    expect(spokenText(await recorded(request)), "the switched-in version was spoken").not.toContain(firstTag!);
  });

  test("an app switching voice output off silences the Assistant too, and its speaker button shows it (C-4)", async ({ page, request }) => {
    const frame = await openApp(page);
    const sentences = Array.from({ length: 20 }, (_, i) => `Assistant sentence ${i + 1}.`).join(" ");
    await assistantSays(page, script(sentences, 10, 50));
    await expect.poll(async () => (await recorded(request)).segments.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.getByTestId("voice-speaker-toggle")).toHaveAttribute("aria-pressed", "true");

    expect(await frame.evaluate(() => (window as unknown as { setOutput: (m: string) => Promise<string> }).setOutput("off"))).toBe("off");
    await expect(page.getByTestId("voice-speaker-toggle")).toHaveAttribute("aria-pressed", "false");
    const heard = (await recorded(request)).segments.length;
    await page.waitForTimeout(SEGMENT_MS * 6);
    // At most the one segment already being synthesized when it stopped.
    expect((await recorded(request)).segments.length).toBeLessThanOrEqual(heard + 1);
    expect(spokenText(await recorded(request))).not.toContain("Assistant sentence 20.");
  });
});
