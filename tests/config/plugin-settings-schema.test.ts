// A plugin's settings panel can offer a fixed list of choices and say what a
// blank field means.
//
//   npm run test:unit -- tests/config/plugin-settings-schema.test.ts
//
// A plugin declares its Settings panel as JSON-schema properties
// (registerSettingsPanel). buildPluginFields read `type`, `title`,
// `description` and `optionsEndpoint` only, so:
//   - `enum: ["wav", "mp3"]` rendered as a free-text box — a typo saved fine
//     and failed at synthesis time;
//   - `default` was dropped, so an empty field gave no hint of the value the
//     plugin actually uses when it is blank.
// Settings reads panels through listConfigSchemas() (GET /api/config).

import { test, expect } from "@playwright/test";
import { listConfigSchemas } from "@/lib/config/registry";
import { registerSettingsPanel, unregisterSettingsPanel } from "@/lib/bos-plugins/settings-registry";

const ID = "schema-probe";

test.afterEach(() => unregisterSettingsPanel(ID));

function fieldsOf() {
  return listConfigSchemas().find((s) => s.namespace === `plugin:${ID}`)!.fields;
}

test("an enum property is a select of exactly those choices", () => {
  registerSettingsPanel({
    pluginId: ID, label: "Schema probe", icon: "Box", order: 50, secretFields: [],
    configSchema: { type: "object", properties: { format: { type: "string", enum: ["wav", "mp3"], description: "Audio format." } } },
  });
  expect(fieldsOf()).toEqual([
    expect.objectContaining({ key: "format", type: "select", options: [{ value: "wav", label: "wav" }, { value: "mp3", label: "mp3" }] }),
  ]);
});

test("a default is shown as the placeholder of the field it applies to", () => {
  registerSettingsPanel({
    pluginId: ID, label: "Schema probe", icon: "Box", order: 50, secretFields: [],
    configSchema: { type: "object", properties: { serverUrl: { type: "string", default: "http://wizzo:8020" }, temperature: { type: "number", default: 0.8 } } },
  });
  const [url, temperature] = fieldsOf();
  expect(url).toEqual(expect.objectContaining({ key: "serverUrl", type: "text", placeholder: "http://wizzo:8020" }));
  expect(temperature).toEqual(expect.objectContaining({ key: "temperature", type: "number", placeholder: "0.8" }));
});
