// The run order of hook sets: what Settings → Hooks drags changes the order of
// the active sets and nothing else, and the page lists them in that order
// (spec 057 FR-010, AS3.2, SC-003; design §3.6 "Order", §8 row 16).
//
//   npm run test:unit -- tests/assistant/plugin-order.test.ts
//
// setPluginOrder wrote `config.active = orderedIds` — so a reorder that listed a
// switched-off set switched it ON, and one that left an active set out switched
// it OFF. `PATCH {order}` on an inactive set inserted it into `active`: on again.
// And the page listed sets in registration order, which is not the order they
// run in.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET, PATCH, PUT } from "../../src/app/api/plugins/route";
import { registerPlugin, unregisterPlugin, readPluginsConfig, writePluginsConfig } from "../../src/lib/plugins/registry";
import type { PluginDefinition, PluginStatus } from "../../src/lib/plugins/types";

const IDS = ["order-a", "order-b", "order-c"];

const probe = (id: string): PluginDefinition => ({
  manifest: { id, name: id, version: "0.0.0", type: "server-plugin", provides: ["extendSystemPrompt"] },
  hooks: { extendSystemPrompt: async () => undefined },
});

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("plugin-order");
  // Registered c, a, b — so registration order is neither run order nor the answer.
  for (const id of ["order-c", "order-a", "order-b"]) registerPlugin(probe(id));
  await writePluginsConfig({ active: ["order-a", "order-b"], disabled: ["order-c"], config: {} });
});
test.afterEach(async () => {
  for (const id of IDS) await unregisterPlugin(id);
  await env.cleanup();
});

const json = (method: string, body: unknown) =>
  new NextRequest("http://bos.test/api/plugins", { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function order(): Promise<string[]> {
  const res = await GET();
  const { plugins } = (await res.json()) as { plugins: PluginStatus[] };
  return plugins.map((p) => p.id).filter((id) => IDS.includes(id));
}

test("a reorder moves the active sets and switches nothing on or off", async () => {
  expect((await PUT(json("PUT", { orderedIds: ["order-c", "order-b", "order-a"] }))).status).toBe(200);
  const config = await readPluginsConfig();
  expect(config.active.filter((id) => IDS.includes(id))).toEqual(["order-b", "order-a"]);
  expect(config.disabled).toContain("order-c");
});

test("a reorder that leaves an active set out keeps it, after the ones it named", async () => {
  await PUT(json("PUT", { orderedIds: ["order-b"] }));
  expect((await readPluginsConfig()).active.filter((id) => IDS.includes(id))).toEqual(["order-b", "order-a"]);
});

test("an inactive set has no run position", async () => {
  const res = await PATCH(json("PATCH", { pluginId: "order-c", order: 0 }));
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/inactive hook has no run position/);
  expect((await readPluginsConfig()).active).not.toContain("order-c");
});

test("an active set moves within the active ones", async () => {
  expect((await PATCH(json("PATCH", { pluginId: "order-b", order: 0 }))).status).toBe(200);
  expect((await readPluginsConfig()).active.filter((id) => IDS.includes(id))).toEqual(["order-b", "order-a"]);
});

test("the page lists the active sets in run order, then the inactive ones", async () => {
  await PUT(json("PUT", { orderedIds: ["order-b", "order-a"] }));
  expect(await order()).toEqual(["order-b", "order-a", "order-c"]);
});
