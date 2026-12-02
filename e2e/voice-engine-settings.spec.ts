import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect, type Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// A plugin voice engine's settings are drawn in Settings → Voice, beside the
// engine they configure.
//
//   npm run e2e:rig run -- e2e/voice-engine-settings.spec.ts
//
// Reported with the higgs-tts item: "It must be possible to configure the
// endpoint url in Settings." Selecting "Higgs Audio v3" as the provider showed
// no settings at all — VoiceTab drew fields only for its two built-in engines —
// and the Server URL lived in a separate "Higgs TTS" page the user had no
// reason to look for. GET /api/voice now names an item engine's settings
// namespace (tests/voice/engine-settings.test.ts); this pins the render path.
//
// Voice is the panel's ONLY page (066 FR-020, 2026-10-24): an item whose
// engines are all ordinary ones has no Settings tab of its own — the "E2E
// Voice TTS" tab was a second copy of the same settings.
//
// Two defects of the form it reuses are pinned with it, found when one
// namespace was drawn on two pages:
//   - ConfigForm saved EVERY field it had loaded, so a page opened before an
//     edit elsewhere (the assistant's config tool, another window) wrote the
//     old value back over it on its next save;
//   - a save that did not answer JSON threw out of the click handler and the
//     form showed nothing at all.
// And one of an item's OWN tab (a panel with no engine, `PLAIN`): a re-read
// while the user types keeps what was typed.
//
// Everything is real: a git marketplace on disk, installed through
// /api/marketplace with consent. afterAll removes it and restores the provider.

const SOURCE = path.join(rigRoot(process.env), "e2e-voice-engine-settings-market");
const MARKET = "e2e-voice-settings-market";
const ITEM = "e2e-voice-settings";
const ENGINE = "E2E Voice";
const PANEL = "E2E Voice TTS";
const NAMESPACE = `plugin:${ITEM}`;
const PLAIN = "e2e-plain-settings";
const PLAIN_PANEL = "E2E Plain Settings";

const PLUGIN = `module.exports = function (sdk) {
  const id = "${ITEM}";
  sdk.registerVoiceEngine({ id, displayName: "${ENGINE}", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });
  sdk.registerSettingsPanel({
    pluginId: id, label: "${PANEL}", icon: "AudioLines", order: 50, secretFields: [],
    configSchema: { type: "object", properties: {
      serverUrl: { type: "string", title: "Server URL", default: "http://localhost:8020" },
      voice: { type: "string", title: "Voice" },
    } },
  });
  return { activate: async () => {} };
};
`;

/** An item with a settings panel and no voice engine: it keeps its own tab. */
const PLAIN_PLUGIN = `module.exports = function (sdk) {
  sdk.registerSettingsPanel({
    pluginId: "${PLAIN}", label: "${PLAIN_PANEL}", icon: "Box", order: 50, secretFields: [],
    configSchema: { type: "object", properties: { note: { type: "string", title: "Note" } } },
  });
  return { activate: async () => {} };
};
`;

function writeMarketplaceRepo() {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/plugin/bos-plugin.json`, JSON.stringify({ id: ITEM, name: ITEM, version: "1.0.0", entry: "index.js" }));
  write(`items/${ITEM}/plugin/index.js`, PLUGIN);
  write(`items/${PLAIN}/plugin/bos-plugin.json`, JSON.stringify({ id: PLAIN, name: PLAIN, version: "1.0.0", entry: "index.js" }));
  write(`items/${PLAIN}/plugin/index.js`, PLAIN_PLUGIN);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Voice Settings Market",
      version: "1",
      items: [
        { id: ITEM, name: "E2E Voice Settings", description: "a voice engine and its settings", serverPlugin: { entrypoint: `items/${ITEM}/plugin`, version: "1.0.0" } },
        { id: PLAIN, name: "E2E Plain Settings", description: "settings and no engine", serverPlugin: { entrypoint: `items/${PLAIN}/plugin`, version: "1.0.0" } },
      ],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

async function openVoiceSettings(page: Page) {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await win.getByRole("button", { name: "Voice", exact: true }).click();
  return win;
}

async function stored(page: Page, namespace = NAMESPACE): Promise<Record<string, unknown>> {
  const { schemas } = (await (await page.request.get("/api/config")).json()) as { schemas: { namespace: string; values: Record<string, unknown> }[] };
  return schemas.find((s) => s.namespace === namespace)!.values;
}

test.describe.configure({ mode: "serial" });

test.describe("Settings → Voice draws a plugin engine's settings", () => {
  let provider: string;

  test.beforeAll(async ({ request }) => {
    provider = ((await (await request.get("/api/voice")).json()) as { config: { ttsProvider: string } }).config.ttsProvider;
    writeMarketplaceRepo();
    const added = await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } });
    expect(added.status(), await added.text()).toBe(200);
    for (const itemId of [ITEM, PLAIN]) {
      const installed = await installMarketplaceFixture(request, MARKET, itemId);
      expect(installed.status(), await installed.text()).toBe(200);
    }
  });

  test.afterAll(async ({ request }) => {
    await request.patch("/api/voice", { data: { patch: { ttsProvider: provider } } });
    for (const itemId of [ITEM, PLAIN]) await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("selecting the engine shows its Server URL, and Save stores it in the item's settings", async ({ page }) => {
    const win = await openVoiceSettings(page);
    await win.getByTestId("voice-tts-provider").selectOption({ label: ENGINE });

    const settings = win.getByTestId("voice-engine-settings");
    await expect(settings.getByText("Server URL", { exact: true })).toBeVisible({ timeout: 15_000 });
    await settings.getByPlaceholder("http://localhost:8020").fill("http://tts.example.test:8020");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText("Saved.")).toBeVisible();
    expect((await stored(page)).serverUrl).toBe("http://tts.example.test:8020");

    // Voice is its only page: no tab of its own (066 FR-020) — while an item
    // with settings and no engine keeps its tab.
    await expect(win.getByRole("button", { name: PANEL, exact: true })).toHaveCount(0);
    await expect(win.getByRole("button", { name: PLAIN_PANEL, exact: true })).toHaveCount(1);
  });

  test("a built-in engine draws no item settings", async ({ page }) => {
    const win = await openVoiceSettings(page);
    await win.getByTestId("voice-tts-provider").selectOption("openai-compatible");
    await expect(win.getByText("API URL", { exact: true })).toBeVisible();
    await expect(win.getByTestId("voice-engine-settings")).toHaveCount(0);
  });

  test("typing while the page re-reads its settings keeps what was typed", async ({ page }) => {
    // Opening a page re-reads its settings (so it never shows stale values).
    // The form used to be REMOUNTED by that re-read, so a reply that landed
    // after the user had started typing threw the typing away — and the
    // "Saved." that followed with it. The re-read is delayed here so it lands
    // mid-edit every time, not just on a slow machine.
    const win = await openVoiceSettings(page);
    let delayReads = true;
    await page.route("**/api/config", async (route) => {
      if (route.request().method() === "GET" && delayReads) await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await win.getByRole("button", { name: PLAIN_PANEL, exact: true }).click();
    await expect(win.getByText("Note", { exact: true })).toBeVisible();
    await win.getByRole("textbox").last().fill("typed-before-the-reread");
    // Let the delayed re-read land, then save.
    await page.waitForResponse((res) => res.url().endsWith("/api/config") && res.request().method() === "GET");
    delayReads = false;
    await expect(win.getByRole("textbox").last()).toHaveValue("typed-before-the-reread");
    await win.getByRole("button", { name: "Save" }).click();
    await expect(win.getByText("Saved.")).toBeVisible();
    expect((await stored(page, `plugin:${PLAIN}`)).note).toBe("typed-before-the-reread");
  });

  test("a page opened before an edit elsewhere does not write the old value back", async ({ page }) => {
    // The engine's settings are loaded in Settings → Voice…
    const win = await openVoiceSettings(page);
    await win.getByTestId("voice-tts-provider").selectOption({ label: ENGINE });
    const settings = win.getByTestId("voice-engine-settings");
    await expect(settings.getByText("Server URL", { exact: true })).toBeVisible({ timeout: 15_000 });
    // …then the same setting changes somewhere else (the assistant's config
    // tool, Settings → Voice in another window)…
    const changed = await page.request.patch("/api/config", { data: { namespace: NAMESPACE, values: { serverUrl: "http://elsewhere.example.test:8020" } } });
    expect(changed.ok()).toBeTruthy();
    // …and the user changes a DIFFERENT field here and saves.
    await settings.getByRole("textbox").last().fill("narrator");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText("Saved.")).toBeVisible();
    expect(await stored(page)).toMatchObject({ serverUrl: "http://elsewhere.example.test:8020", voice: "narrator" });
  });

  test("a save that fails says so", async ({ page }) => {
    await page.route("**/api/config", (route) =>
      route.request().method() === "PATCH" ? route.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad Gateway</html>" }) : route.continue(),
    );
    const win = await openVoiceSettings(page);
    await win.getByTestId("voice-tts-provider").selectOption({ label: ENGINE });
    const settings = win.getByTestId("voice-engine-settings");
    await settings.getByPlaceholder("http://localhost:8020").fill("http://tts.example.test:9000");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText(/^Error: .*502/)).toBeVisible();
  });
});
