// A plugin voice engine's settings are reachable from Settings → Voice.
//
//   npm run test:unit -- tests/voice/engine-settings.test.ts
//
// Reported with the higgs-tts item: "It must be possible to configure the
// endpoint url in Settings." The item registers its Server URL in its own
// settings panel (`plugin:higgs-tts`), and Settings → Voice — where the engine
// is chosen — drew fields only for the two built-in engines:
//
//   {cfg.ttsProvider === "openai-compatible" && ( … API URL … )}
//   {cfg.ttsProvider === "omnivoice" && ( … Omnivoice URL … )}
//
// so selecting "Higgs Audio v3" showed no settings at all. GET /api/voice did
// not say where an engine's settings live, so the tab could not have drawn
// them. An item has at most one settings panel, under its own id (the SDK
// refuses any other), which makes the answer unambiguous: an item engine's
// settings are its item's panel — `settingsNamespace`, the one config namespace
// both Settings tabs save to.
//
// The engine's own `configSchema` was a second, unread way to declare the same
// fields (live-avatar declared them twice); it is retired.
//
// Driven through the product path: the item is installed (which loads its
// plugin) and the route the tab reads is asked.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { GET } from "../../src/app/api/voice/route";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("engine-settings");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

const engine = (id: string) => `sdk.registerVoiceEngine({ id: ${JSON.stringify(id)}, displayName: "Fake", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });`;
const panel = `sdk.registerSettingsPanel({ pluginId: id, label: "Fake TTS", icon: "AudioLines", order: 50, configSchema: { type: "object", properties: { serverUrl: { type: "string", title: "Server URL" } } }, secretFields: [] });`;

type EngineView = { id: string; settingsNamespace?: string; configSchema?: unknown };
async function engines(): Promise<EngineView[]> {
  const res = await GET();
  expect(res.status).toBe(200);
  return ((await res.json()) as { engines: EngineView[] }).engines;
}

test("an item's engine names its item's settings panel", async () => {
  const id = uid("voice-item");
  await installOwnItem({ id, plugin: `${engine(id)}\n${panel}\n  return { activate: async () => {} };` });
  expect((await engines()).find((e) => e.id === id)?.settingsNamespace).toBe(`plugin:${id}`);
});

test("the panel is found by the item that owns the engine, not by the engine's id", async () => {
  // An item may name its engine anything; its panel is under the item's id.
  const id = uid("voice-item");
  const engineId = `${id}-engine`;
  await installOwnItem({ id, plugin: `${engine(engineId)}\n${panel}\n  return { activate: async () => {} };` });
  expect((await engines()).find((e) => e.id === engineId)?.settingsNamespace).toBe(`plugin:${id}`);
});

test("an item engine with no settings panel names none", async () => {
  const id = uid("voice-item");
  await installOwnItem({ id, plugin: `${engine(id)}\n  return { activate: async () => {} };` });
  const view = (await engines()).find((e) => e.id === id);
  expect(view).toBeDefined();
  expect(view).not.toHaveProperty("settingsNamespace");
});

test("BOS's built-in engines name none — Settings → Voice draws their fields itself", async () => {
  const builtIn = (await engines()).filter((e) => e.id === "openai-compatible" || e.id === "omnivoice");
  expect(builtIn.map((e) => e.id).sort()).toEqual(["omnivoice", "openai-compatible"]);
  for (const e of builtIn) expect(e).not.toHaveProperty("settingsNamespace");
});

test("an engine carries no configSchema of its own — its settings are the panel", async () => {
  const id = uid("voice-item");
  await installOwnItem({ id, plugin: `${engine(id)}\n${panel}\n  return { activate: async () => {} };` });
  for (const e of await engines()) expect(e).not.toHaveProperty("configSchema");
});
