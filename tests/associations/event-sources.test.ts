// 086: a service's and a plugin's `emits` reach the event types Settings lists — read
// from the live service registry and from each installed item's plugin manifest, not
// from a copy. (An app's own emits are covered in events-route.test.ts.)
//
//   npm run test:unit -- tests/associations/event-sources.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { listInstalledItems } from "../../src/system/items/installed";
import { GET } from "../../src/app/api/associations/events/route";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import * as kernel from "../../src/lib/events/kernel";
import type { EventsListing } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem } from "../apps/_item-fixture";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(async () => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-event-sources"));
  await kernel.startEventKernel();
});
test.afterEach(async () => {
  serviceRegistry().unregisterInstalled("evsvc");
  await env.cleanup();
});

const listing = async () => (await (await GET()).json()) as EventsListing;
const find = (l: EventsListing, type: string) => l.types.find((t) => t.type === type);

test("a plugin's emits (bos-plugin.json) are listed under the plugin", async () => {
  await installOwnItem({
    id: "evplug",
    files: {
      "plugin/bos-plugin.json": JSON.stringify({ id: "evplug", name: "Ev Plug", version: "1.0.0", entry: "index.js", emits: [{ type: "com.test.plug.tick", displayName: "A tick", file: "log" }] }),
      "plugin/index.js": "module.exports = function (sdk) { return {}; };\n",
    },
  });
  expect(find(await listing(), "com.test.plug.tick")).toMatchObject({ displayName: "A tick", declaredBy: "plugin", declaredById: "evplug", file: "log" });
});

test("a service's emits (service.json) are listed under the service", async () => {
  serviceRegistry().registerInstalled("evsvc", { id: "evsvc", name: "Ev Svc", version: "1.0.0", entry: "index.js", emits: [{ type: "com.test.svc.done", displayName: "Svc done" }] }, "/items/evsvc");
  expect(find(await listing(), "com.test.svc.done")).toMatchObject({ displayName: "Svc done", declaredBy: "service", declaredById: "evsvc" });
});

test("a plugin whose manifest cannot be read is left out — the others still list", async () => {
  await installOwnItem({
    id: "evplug",
    files: {
      "plugin/bos-plugin.json": JSON.stringify({ id: "evplug", name: "Ev Plug", version: "1.0.0", entry: "index.js", emits: [{ type: "com.test.plug.tick", displayName: "A tick" }] }),
      "plugin/index.js": "module.exports = function (sdk) { return {}; };\n",
    },
  });
  serviceRegistry().registerInstalled("evsvc", { id: "evsvc", name: "Ev Svc", version: "1.0.0", entry: "index.js", emits: [{ type: "com.test.svc.done", displayName: "Svc done" }] }, "/items/evsvc");
  // The plugin's manifest is damaged AFTER install (a hand edit): its emits are
  // unknowable, but one damaged item must not take the whole list down.
  const item = (await listInstalledItems()).find((i) => i.id === "evplug");
  writeFileSync(join(item!.itemPath, "plugin", "bos-plugin.json"), "{ not json");
  const res = await GET();
  expect(res.status).toBe(200);
  const l = (await res.json()) as EventsListing;
  expect(find(l, "com.test.plug.tick")).toBeUndefined();
  expect(find(l, "com.test.svc.done")).toBeTruthy();
});
