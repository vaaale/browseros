// An item's voice-engine settings have ONE Settings page (spec 066 FR-020,
// C-12; design §12.5 ADR-14).
//
//   npm run test:unit -- tests/config/engine-panel-tab.test.ts
//
// Reported 2026-10-24: Settings showed a top-level "Higgs TTS" tab, while
// exactly the same settings were drawn inside Settings → Voice under the
// engine picker. `listConfigSchemas()` listed every item panel as a tab:
//
//   const pluginSchemas = listSettingsPanels().map(pluginSchemaFor);
//
// and nothing told Settings that Voice already draws one of them
// (`engineSettingsNamespace`, GET /api/voice). The panel must stay LISTED —
// Voice's EngineSettings reads it from GET /api/config, the assistant's
// config tools list it, and its saves go through PATCH /api/config — so the
// schema says where it is drawn (`drawnIn: "voice"`) and the sidebar leaves it
// out. An item with an audio SINK (live-avatar) keeps its tab: a sink works
// whatever engine is selected, and Voice draws only the selected engine's
// panel. A link to the retired tab opens Voice — decided by the one judge,
// POST /api/config/link.
//
// Driven through the product path: the items are installed (which loads their
// plugins) and the routes Settings and the broker call are asked.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { GET, PATCH } from "../../src/app/api/config/route";
import { POST as LINK } from "../../src/app/api/config/link/route";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("engine-panel-tab");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

const engine = (id: string) => `sdk.registerVoiceEngine({ id: ${JSON.stringify(id)}, displayName: "Fake", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });`;
const sink = (id: string) =>
  `sdk.registerVoiceEngine({ id: ${JSON.stringify(id)}, displayName: "Fake sink", speak: async () => ({ durationMs: 0 }), interrupt: async () => {}, isSinkActive: () => false, playAudio: async () => {} });`;
const panel = `sdk.registerSettingsPanel({ pluginId: id, label: "Fake TTS", icon: "AudioLines", order: 50, configSchema: { type: "object", properties: { serverUrl: { type: "string", title: "Server URL" } } }, secretFields: [] });`;
const activate = "\n  return { activate: async () => {} };";

type Schema = { namespace: string; title: string; drawnIn?: string; values: Record<string, unknown> };
async function schemas(): Promise<Schema[]> {
  const res = await GET();
  expect(res.status).toBe(200);
  return ((await res.json()) as { schemas: Schema[] }).schemas;
}
const schemaOf = async (id: string) => (await schemas()).find((s) => s.namespace === `plugin:${id}`);

async function link(body: unknown) {
  const res = await LINK(new NextRequest("http://bos.test/api/config/link", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as { link?: unknown; error?: string; name?: string } };
}

test("an item whose only engine is an ordinary one: its panel is listed, drawn in Voice — not a tab of its own", async () => {
  const id = uid("plain-engine");
  await installOwnItem({ id, plugin: `${engine(id)}\n${panel}${activate}` });
  expect(await schemaOf(id)).toMatchObject({ title: "Fake TTS", drawnIn: "voice" });
});

test("an item with an audio sink keeps its tab — the sink works whatever engine is selected (live-avatar)", async () => {
  const id = uid("sink-engine");
  await installOwnItem({ id, plugin: `${engine(`${id}-tts`)}\n${sink(id)}\n${panel}${activate}` });
  const schema = await schemaOf(id);
  expect(schema).toBeDefined();
  expect(schema).not.toHaveProperty("drawnIn");
});

test("an item with a panel and no voice engine keeps its tab", async () => {
  const id = uid("no-engine");
  await installOwnItem({ id, plugin: `${panel}${activate}` });
  const schema = await schemaOf(id);
  expect(schema).toBeDefined();
  expect(schema).not.toHaveProperty("drawnIn");
});

test("a panel drawn in Voice still loads and saves through /api/config", async () => {
  const id = uid("plain-engine");
  await installOwnItem({ id, plugin: `${engine(id)}\n${panel}${activate}` });
  const res = await PATCH(new NextRequest("http://bos.test/api/config", { method: "PATCH", body: JSON.stringify({ namespace: `plugin:${id}`, values: { serverUrl: "http://tts.test:8000" } }) }));
  expect(res.status).toBe(200);
  expect((await schemaOf(id))?.values.serverUrl).toBe("http://tts.test:8000");
});

test("a link to the retired tab opens Settings → Voice; a sink item's link opens its own tab", async () => {
  const plain = uid("plain-engine");
  const withSink = uid("sink-engine");
  await installOwnItem({ id: plain, plugin: `${engine(plain)}\n${panel}${activate}` });
  await installOwnItem({ id: withSink, plugin: `${sink(withSink)}\n${panel}${activate}` });
  expect(await link({ tab: `plugin:${plain}` })).toEqual({ status: 200, json: { link: { tab: "voice" } } });
  expect(await link({ tab: `plugin:${withSink}` })).toEqual({ status: 200, json: { link: { tab: `plugin:${withSink}` } } });
  // Judged as the panel's own page first: it has no sections, so one is refused as before.
  const refused = await link({ tab: `plugin:${plain}`, section: "x" });
  expect(refused.status).toBe(404);
  expect(refused.json.name).toBe("SettingsLinkRefusedError");
});
