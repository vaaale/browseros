// 086 ADR-4: the config system's `map` field — a keyed list of text values — and
// the ONE function that turns what a caller sends into one. The Settings route
// receives a JSON object; the assistant's `config_set` receives a JSON string.
// (The end-to-end path, through the route and the tool, is in
// tests/associations/config.test.ts, where a map field has a namespace to live in.)
//
//   npm run test:unit -- tests/config/map-field.test.ts

import { test, expect } from "@playwright/test";
import { coerceMapField } from "../../src/lib/config/map-field";

test("an object of text values is the map", () => {
  expect(coerceMapField("files", { ".md": "agentic-text-editor" })).toEqual({ ".md": "agentic-text-editor" });
});

test("a JSON string of such an object is the same map — what config_set is given", () => {
  expect(coerceMapField("files", '{ ".md": "agentic-text-editor", "video/*": "html-viewer" }')).toEqual({ ".md": "agentic-text-editor", "video/*": "html-viewer" });
});

test("an empty map is allowed — it is how every entry is removed", () => {
  expect(coerceMapField("files", {})).toEqual({});
  expect(coerceMapField("files", "{}")).toEqual({});
});

test("anything else is refused, naming the field", () => {
  for (const bad of [null, undefined, 3, true, [], ["a"], "not json", "[1]", '"x"', { a: 1 }, { a: null }, { a: { b: "c" } }, '{"a": 1}']) {
    expect(() => coerceMapField("files", bad), JSON.stringify(bad)).toThrow(/files must be a JSON object whose values are text/);
  }
});
