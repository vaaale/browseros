// 086: GET /api/associations/event — the ONE answer about an event that both paths
// act on: what Open uses (the app associated with its type, else its namespace, else
// nothing → the Event Viewer's detail view), what Open with lists (every app with a
// handler for it), and — for an event that refers to a file — that file's own Open
// and Open with. Driven through the route handler, with apps installed through
// installItem and events emitted through the kernel's API.
//
//   npm run test:unit -- tests/associations/event-route.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/associations/event/route";
import * as eventsApi from "../../src/lib/events/api";
import * as kernel from "../../src/lib/events/kernel";
import { removeAppSymlink } from "../../src/system/marketplace/install/symlinkManager";
import { writeNamespace } from "../../src/lib/config/store";
import type { EventAnswer } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(async () => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-event-route"));
  await kernel.startEventKernel();
});
test.afterEach(() => env.cleanup());

const SRC = { appId: "test", name: "Test" };
const emit = async (type: string, payload: Record<string, unknown> = { summary: "x" }) => (await eventsApi.emit({ type, payload, source: SRC })).id;
const ask = (id: string) => GET(new NextRequest(`http://bos/api/associations/event?id=${encodeURIComponent(id)}`));
const answer = async (id: string): Promise<EventAnswer> => {
  const res = await ask(id);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as EventAnswer;
};
const associate = (events: Record<string, string>) => writeNamespace("app-associations", { events });
const H = (id: string, type: string, displayName = id) => ({ id, type, displayName });
// A namespace of the test's own: the built-in apps really do handle com.bos.self-heal.*.
const FIX = "com.test.assoc.fix_ready";

test("Open with lists every app with a handler for the event — exact, namespace and * alike", async () => {
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*", "Open self-heal")] });
  await env.install("asker", "Asker", [], { eventHandlers: [H("ask", "*", "Ask the assistant about this event")] });
  await env.install("other", "Other", [], { eventHandlers: [H("g", "com.test.other.*")] });
  const a = await answer(await emit(FIX));
  expect(a.event).toMatchObject({ type: FIX });
  // …and the built-in Assistant, whose one handler covers every event (086).
  expect(a.capable.map((c) => [c.appId, c.label]).sort()).toEqual([
    ["asker", "Ask the assistant about this event"],
    ["chat", "Ask the assistant about this event"],
    ["studio", "Open self-heal"],
  ]);
});

test("nothing configured: Open has no app — the Event Viewer's detail view — even with one handler installed", async () => {
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*")] });
  expect(await answer(await emit(FIX))).toMatchObject({ open: null, skipped: [], configError: null });
});

test("Open follows the user's association: the exact type, then the namespace", async () => {
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*")] });
  await env.install("asker", "Asker", [], { eventHandlers: [H("ask", "*")] });
  const id = await emit(FIX);
  await associate({ "com.test.assoc.*": "studio" });
  expect((await answer(id)).open).toMatchObject({ kind: "app", key: "com.test.assoc.*", app: { appId: "studio" } });
  await associate({ "com.test.assoc.*": "studio", [FIX]: "asker" });
  expect((await answer(id)).open).toMatchObject({ kind: "app", key: FIX, app: { appId: "asker" } });
});

test("an association that cannot be honoured is skipped with its reason and the lookup goes on", async () => {
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*")] });
  const id = await emit(FIX);
  await associate({ [FIX]: "vanished", "com.test.assoc.*": "studio" });
  const a = await answer(id);
  expect(a.open).toMatchObject({ app: { appId: "studio" } });
  expect(a.skipped).toEqual([expect.objectContaining({ key: FIX, appId: "vanished", why: "not-installed" })]);
});

test("a damaged associations file is reported; Open falls back and Open with still lists", async () => {
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*")] });
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "app-associations.json"), "{ not json");
  const a = await answer(await emit(FIX));
  expect(a.open).toBeNull();
  expect(a.configError).toMatch(/app-associations\.json/);
  expect(a.capable.map((c) => c.appId)).toEqual(["chat", "studio"]);
});

test("install and uninstall change the answer with no restart — nothing was registered, so nothing is stale", async () => {
  const id = await emit(FIX);
  const ids = async () => (await answer(id)).capable.map((c) => c.appId);
  expect(await ids()).toEqual(["chat"]); // the built-in Assistant handles every event
  await env.install("studio", "Studio", [], { eventHandlers: [H("sh", "com.test.assoc.*")] });
  expect(await ids()).toEqual(["chat", "studio"]);
  await removeAppSymlink("studio");
  expect(await ids()).toEqual(["chat"]);
});

test("an event that refers to a file also answers that file: Open and Open with for it, by the file's own associations", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: ["render", "edit"] }]);
  await env.install("emitter", "Emitter", [], { emits: [{ type: "com.x.report.written", displayName: "A report was written", file: "path" }] });
  env.file("/Reports/week-47.md", "# week 47");
  await env.associate({ "text/*": "editor" });
  const a = await answer(await emit("com.x.report.written", { summary: "done", path: "/Reports/week-47.md" }));
  expect(a.file).toMatchObject({ path: "/Reports/week-47.md", answer: { mime: "text/markdown" } });
  expect((a.file as { answer: { open: { appId: string } | null; capable: { appId: string }[] } }).answer.open).toMatchObject({ appId: "editor" });
  expect((a.file as { answer: { capable: { appId: string }[] } }).answer.capable.map((c) => c.appId)).toContain("editor");
  expect(a.open).toBeNull(); // the file is offered; the event's own Open is still the detail view
});

test("an association of @file opens the event's file", async () => {
  await env.install("emitter", "Emitter", [], { emits: [{ type: "com.x.report.written", displayName: "A report was written", file: "path" }] });
  env.file("/Reports/a.txt", "x");
  await associate({ "com.x.report.written": "@file" });
  const a = await answer(await emit("com.x.report.written", { path: "/Reports/a.txt" }));
  expect(a.open).toEqual({ kind: "file", key: "com.x.report.written" });
});

test("a file field the payload does not fill, or a file that is gone, is said — the event still answers", async () => {
  await env.install("emitter", "Emitter", [], { emits: [{ type: "com.x.report.written", displayName: "A report was written", file: "path" }] });
  const none = await answer(await emit("com.x.report.written", { summary: "no path here" }));
  expect(none.file).toBeNull();
  expect(none.fileProblem).toMatch(/path/);
  const gone = await answer(await emit("com.x.report.written", { path: "/Reports/missing.md" }));
  expect(gone.file).toMatchObject({ path: "/Reports/missing.md", error: expect.stringMatching(/ENOENT|no such file|not found/i) });
});

test("an unknown event is a 404, no id a 400", async () => {
  expect((await ask("nope")).status).toBe(404);
  expect((await GET(new NextRequest("http://bos/api/associations/event"))).status).toBe(400);
});
