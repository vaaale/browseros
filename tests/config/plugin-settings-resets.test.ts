// A setting that resets another, in the same save (spec 070 FR-020, SC-008;
// design D-14; higgs-tts Q-5, answered: switching the Server API clears its
// Voice).
//
//   npm run test:unit -- tests/config/plugin-settings-resets.test.ts
//
// An item's settings panel is saved by core's generic config route, and the
// item has no hook into that save (`registry.ts`, the synthesized
// registration):
//
//   save: async (patch) => { await patchNamespace(namespace, patch); },
//
// so higgs-tts could not clear its Voice when the user switched servers: the
// old server's voice stayed selected, and every reply then failed with
// "Settings → Voice's voice is not on Higgs Audio v3's server". A property may
// now declare `resets: [field, …]`, applied by core inside the one save.
//
// Through PATCH /api/config — the route Settings' ConfigForm calls.
//
// Production, 2026-10-24 (BOS 070, higgs-tts 0.3.0): `data/config/plugin:
// higgs-tts.json` held `{"serverUrl":…, "voice":"preteen-girl-2", "api":
// "sglang-omni"}` — the wrapper's voice on sglang-omni, so every reply was
// refused with 422. The first `withResets` compared EFFECTIVE values, a stored
// value else the property's CURRENT `default`:
//
//   return v === undefined || v === null || v === "" ? properties[key]?.default ?? "" : v;
//
// A config written before 0.3.0 has no `api`; it ran on the wrapper, and
// 0.3.0's default is sglang-omni. Saving "sglang-omni" therefore read as
// "sglang-omni → sglang-omni" and cleared nothing, though the voice had been
// chosen on the other server. And `if (!(cleared in patch))` kept any voice
// the patch merely CARRIED, so a client that saves the whole panel (the
// stored voice among its values) could never have it cleared. Now: a change
// is a change of the STORED value — never a default, which moves between
// versions — and a field the patch carries unchanged is cleared.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { PATCH } from "../../src/app/api/config/route";
import { readNamespace, writeNamespace } from "../../src/lib/config/store";
import { registerSettingsPanel, unregisterSettingsPanel } from "../../src/lib/bos-plugins/settings-registry";

const ID = `resets-probe-${process.pid}`;
const NS = `plugin:${ID}`;
let env: ReturnType<typeof useTestDataDir>;

test.beforeEach(() => {
  env = useTestDataDir("plugin-settings-resets");
  registerSettingsPanel({
    pluginId: ID, label: "Resets probe", icon: "Box", order: 50, secretFields: [],
    configSchema: {
      type: "object",
      properties: {
        api: { type: "string", enum: ["sglang-omni", "wrapper"], default: "sglang-omni", resets: ["voice"] },
        serverUrl: { type: "string" },
        voice: { type: "string" },
      },
    },
  });
});
test.afterEach(async () => {
  unregisterSettingsPanel(ID);
  await env.cleanup();
});

async function save(values: Record<string, unknown>) {
  const res = await PATCH(new NextRequest("http://localhost/api/config", { method: "PATCH", body: JSON.stringify({ namespace: NS, values }) }));
  return { status: res.status, body: (await res.json()) as { values: Record<string, unknown> } };
}

test("changing the field clears the fields it resets, in the same save — and the answer shows it (FR-020)", async () => {
  await writeNamespace(NS, { serverUrl: "http://old:8020", voice: "adult-man-1" });
  const res = await save({ api: "wrapper" });
  expect(res.status).toBe(200);
  expect(res.body.values).toMatchObject({ api: "wrapper", voice: "", serverUrl: "http://old:8020" });
  expect(await readNamespace(NS)).toEqual({ serverUrl: "http://old:8020", api: "wrapper" });
});

test("saving the value it already has clears nothing", async () => {
  await writeNamespace(NS, { api: "sglang-omni", voice: "mira" });
  await save({ api: "sglang-omni" });
  expect(await readNamespace(NS)).toEqual({ voice: "mira", api: "sglang-omni" });
  await save({ api: "sglang-omni", serverUrl: "http://x" });
  expect(await readNamespace(NS)).toMatchObject({ voice: "mira" });
});

/** What Settings' GET /api/config answers for the panel — every field, blank
 *  when not stored — sent back whole: the shape of a client that saves the
 *  whole panel. */
const wholePanel = (stored: Record<string, unknown>, edits: Record<string, unknown>) =>
  ({ api: "", serverUrl: "", voice: "", ...stored, ...edits });

test("a value set where none was stored is a change — never compared with today's default, which moves between versions (production, 2026-10-24)", async () => {
  // Written before higgs-tts 0.3.0: no `api`, so the wrapper; 0.3.0's default is sglang-omni.
  const before = { serverUrl: "http://192.168.1.214:8000", voice: "preteen-girl-2" };
  await writeNamespace(NS, before);
  await save({ api: "sglang-omni" }); // what ConfigForm sends: the edit
  expect(await readNamespace(NS)).toEqual({ serverUrl: "http://192.168.1.214:8000", api: "sglang-omni" });

  await writeNamespace(NS, before);
  await save(wholePanel(before, { api: "sglang-omni" })); // the whole panel
  expect(await readNamespace(NS)).toEqual({ serverUrl: "http://192.168.1.214:8000", api: "sglang-omni" });
});

test("a whole-panel save that changes the field clears the fields it resets, though it carries them unchanged", async () => {
  const stored = { api: "wrapper", serverUrl: "http://old:8020", voice: "preteen-girl-2" };
  await writeNamespace(NS, stored);
  const res = await save(wholePanel(stored, { api: "sglang-omni" }));
  expect(res.status).toBe(200);
  expect(res.body.values).toMatchObject({ api: "sglang-omni", voice: "" });
  expect(await readNamespace(NS)).toEqual({ api: "sglang-omni", serverUrl: "http://old:8020" });
});

test("a whole-panel save that changes nothing it resets on clears nothing — blank and not stored are the same", async () => {
  const stored = { serverUrl: "http://old:8020", voice: "mira" };
  await writeNamespace(NS, stored);
  await save(wholePanel(stored, { serverUrl: "http://new:8000" })); // api: "" — still not set
  expect(await readNamespace(NS)).toMatchObject({ voice: "mira", serverUrl: "http://new:8000" });
  await writeNamespace(NS, { api: "wrapper", voice: "mira" });
  await save(wholePanel({ api: "wrapper", voice: "mira" }, {}));
  expect(await readNamespace(NS)).toMatchObject({ api: "wrapper", voice: "mira" });
});

test("a field the same save CHANGES itself is kept: the user's own pick (Q-11)", async () => {
  await writeNamespace(NS, { api: "wrapper", voice: "adult-man-1" });
  await save({ api: "sglang-omni", voice: "default" });
  expect(await readNamespace(NS)).toEqual({ api: "sglang-omni", voice: "default" });
  await writeNamespace(NS, { api: "wrapper", voice: "adult-man-1" });
  await save(wholePanel({ api: "wrapper", voice: "adult-man-1" }, { api: "sglang-omni", voice: "default" }));
  expect(await readNamespace(NS)).toMatchObject({ api: "sglang-omni", voice: "default" });
});

test("a malformed resets declaration is refused when the panel is registered, naming it", () => {
  expect(() => registerSettingsPanel({
    pluginId: `${ID}-bad`, label: "Bad", icon: "Box", order: 50, secretFields: [],
    configSchema: { type: "object", properties: { api: { type: "string", resets: ["nowhere"] } } },
  })).toThrow(/api.*resets.*"nowhere".*not a field/);
});
