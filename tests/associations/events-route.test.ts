// 086: GET /api/associations/events — every event type BOS knows, with the apps that
// can handle it, the association set for it and the one a namespace gives it: what
// Settings → Associations → Events draws.
//
//   npm run test:unit -- tests/associations/events-route.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { GET } from "../../src/app/api/associations/events/route";
import * as eventsApi from "../../src/lib/events/api";
import * as kernel from "../../src/lib/events/kernel";
import { writeNamespace } from "../../src/lib/config/store";
import type { EventsListing } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(async () => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-events-route"));
  await kernel.startEventKernel();
});
test.afterEach(() => env.cleanup());

const listing = async (): Promise<EventsListing> => {
  const res = await GET();
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as EventsListing;
};
const row = (l: EventsListing, type: string) => l.types.find((t) => t.type === type);
const FIX = "com.bos.self-heal.fix_ready";

test("core's catalogue is listed with readable names before any event has been emitted", async () => {
  const l = await listing();
  expect(row(l, FIX)).toMatchObject({ displayName: "A fix is ready", declaredBy: "core", undeclared: false });
  expect(row(l, "gitlab.issue.opened")).toBeTruthy();
});

test("an installed app's emits are listed, with the payload field that names a file", async () => {
  await env.install("emitter", "Emitter", [], { emits: [{ type: "com.x.report.written", displayName: "A report was written", file: "path" }] });
  expect(row(await listing(), "com.x.report.written")).toMatchObject({ displayName: "A report was written", declaredBy: "app", declaredById: "emitter", file: "path" });
});

test("a type seen in the store that nobody declared is listed, marked undeclared", async () => {
  await eventsApi.emit({ type: "com.example.build.done", payload: {}, source: { appId: "assistant", name: "Assistant" } });
  expect(row(await listing(), "com.example.build.done")).toMatchObject({ undeclared: true, declaredBy: "seen" });
});

test("each type carries the apps that can handle it, its own association and the one its namespace gives it", async () => {
  // A namespace of the test's own: the built-in apps really do handle com.bos.self-heal.*.
  await env.install("emitter", "Emitter", [], {
    emits: [
      { type: "com.test.assoc.fix_ready", displayName: "Fix ready" },
      { type: "com.test.assoc.decision_needed", displayName: "Decision needed" },
    ],
  });
  await env.install("studio", "Studio", [], { eventHandlers: [{ id: "sh", type: "com.test.assoc.*", displayName: "Open it" }] });
  await env.install("asker", "Asker", [], { eventHandlers: [{ id: "ask", type: "*", displayName: "Ask" }] });
  await writeNamespace("app-associations", { events: { "com.test.assoc.*": "studio", "com.test.assoc.decision_needed": "asker" } });
  const l = await listing();
  expect(row(l, "com.test.assoc.fix_ready")).toMatchObject({ own: null, inherited: { key: "com.test.assoc.*", appId: "studio" } });
  expect(row(l, "com.test.assoc.fix_ready")?.capable.map((c) => c.appId).sort()).toContain("studio");
  expect(row(l, "com.test.assoc.decision_needed")).toMatchObject({ own: "asker" });
  expect(l.associations).toEqual({ "com.test.assoc.*": "studio", "com.test.assoc.decision_needed": "asker" });
});

test("a damaged associations file is reported, and the types still list", async () => {
  const { mkdirSync, writeFileSync } = await import("fs");
  const { join } = await import("path");
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "app-associations.json"), "{ not json");
  const l = await listing();
  expect(l.configError).toMatch(/app-associations\.json/);
  expect(row(l, FIX)).toBeTruthy();
});
