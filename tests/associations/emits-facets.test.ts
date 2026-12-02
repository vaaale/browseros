// 086 FR-008: a service and a plugin declare the event types they emit, in
// service.json / bos-plugin.json, judged by the same reader as app.json's — a bad
// declaration fails the install naming the file and field.
//
//   npm run test:unit -- tests/associations/emits-facets.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { validateManifest } from "../../src/core/service/manifestValidator";
import { checkPluginManifest } from "../../src/lib/bos-plugins/manifest";

const SERVICE = { id: "svc", name: "Svc", version: "1.0.0", entry: "index.js" };

test("a service's emits are checked; a bad one is an error naming the field", async () => {
  expect((await validateManifest({ ...SERVICE, emits: [{ type: "com.x.svc.done", displayName: "Done" }] })).valid).toBe(true);
  const bad = await validateManifest({ ...SERVICE, emits: [{ type: "done", displayName: "Done" }] });
  expect(bad.valid).toBe(false);
  expect(bad.errors.join("\n")).toMatch(/service\.json: emits\[0\]\.type "done"/);
});

test("a plugin manifest's emits are checked; a bad one fails the check naming the file", () => {
  const ok = checkPluginManifest({ id: "p", name: "P", version: "1", emits: [{ type: "com.x.p.done", displayName: "Done", file: "path" }] }, "p", "/i/plugin/bos-plugin.json");
  expect(ok.manifest.emits).toEqual([{ type: "com.x.p.done", displayName: "Done", file: "path" }]);
  expect(() => checkPluginManifest({ id: "p", name: "P", version: "1", emits: [{ type: "com.x.*", displayName: "x" }] }, "p", "/i/plugin/bos-plugin.json")).toThrow(
    /bos-plugin\.json: emits\[0\]\.type "com\.x\.\*"/,
  );
});
