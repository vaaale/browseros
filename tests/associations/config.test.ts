// 086 ADR-4: the `app-associations` config namespace — through the Settings
// route and the assistant's config_set, NOT the helper behind them: what a user or
// the assistant can save, and what is refused ("the API refuses any app that did
// not declare the key").
//
//   npm run test:unit -- tests/associations/config.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET, PATCH } from "../../src/app/api/config/route";
import { configTools } from "../../src/lib/assistant/tools/server/config";
import { readNamespace } from "../../src/lib/config/store";
import { removeAppSymlink } from "../../src/system/marketplace/install/symlinkManager";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(async () => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-config"));
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: ["render", "edit"] }]);
  await env.install("player", "Player", [{ type: "video/*", capabilities: ["render"] }]);
});
test.afterEach(() => env.cleanup());

const patch = (files: unknown) =>
  PATCH(new NextRequest("http://bos/api/config", { method: "PATCH", body: JSON.stringify({ namespace: "app-associations", values: { files } }) }));
const error = async (res: Response) => ((await res.json()) as { error: string }).error;
const stored = async () => (await readNamespace("app-associations")).files;

test("Settings → Associations is a config namespace drawn by its own component, holding a map", async () => {
  const body = (await (await GET()).json()) as { schemas: { namespace: string; customComponent?: string; fields: { key: string; type: string }[] }[] };
  const s = body.schemas.find((x) => x.namespace === "app-associations");
  expect(s).toMatchObject({ customComponent: "app-associations", fields: [{ key: "files", type: "map" }, { key: "events", type: "map" }] });
});

test("an association for an app that declared the key is saved — keys normalised", async () => {
  const res = await patch({ ".MD": "editor", "Video/*": "player" });
  expect(res.status).toBe(200);
  expect(await stored()).toEqual({ ".md": "editor", "video/*": "player" });
});

test("an app that is not installed is refused, naming it", async () => {
  const res = await patch({ ".md": "ghost" });
  expect(res.status).toBe(400);
  expect(await error(res)).toMatch(/"ghost" is not installed/);
  expect(await stored()).toBeUndefined();
});

test("an app that did not declare the key is refused, naming both", async () => {
  const res = await patch({ "video/*": "editor" });
  expect(res.status).toBe(400);
  expect(await error(res)).toMatch(/Editor does not declare video\/\*/);
});

test("a key that is not a file type is refused", async () => {
  expect(await error(await patch({ "nonsense": "editor" }))).toMatch(/"nonsense" is not a file type/);
});

test("an app that cannot render is not offered, so it is refused", async () => {
  await env.install("editonly", "Edit Only", [{ type: "text/markdown", capabilities: ["edit"] }]);
  expect(await error(await patch({ "text/markdown": "editonly" }))).toMatch(/Edit Only does not declare text\/markdown/);
});

test("an entry already saved whose app is since gone does not block changing the others", async () => {
  await patch({ ".md": "editor", "video/*": "player" });
  await removeAppSymlink("player");
  const res = await patch({ ".md": "editor", "video/*": "player", ".txt": "editor" });
  expect(res.status).toBe(200);
  expect(await stored()).toEqual({ ".md": "editor", "video/*": "player", ".txt": "editor" });
});

test("the assistant sets it with config_set, as a JSON string; a refusal reaches it as text", async () => {
  const set = configTools().config_set;
  const ok = await set.execute({ namespace: "app-associations", key: "files", value: '{".md": "editor"}' }, {} as never);
  expect(String(ok)).toMatch(/Updated app-associations\.files/);
  expect(await stored()).toEqual({ ".md": "editor" });
  const refused = await set.execute({ namespace: "app-associations", key: "files", value: '{"video/*": "editor"}' }, {} as never);
  expect(String(refused)).toMatch(/Error: config_set: .*Editor does not declare video\/\*/);
  expect(await stored()).toEqual({ ".md": "editor" });
});

test("a damaged file is the tab's loadError — not an empty map that the next save would write over", async () => {
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "app-associations.json"), "{ not json");
  const body = (await (await GET()).json()) as { schemas: { namespace: string; loadError?: string }[] };
  expect(body.schemas.find((x) => x.namespace === "app-associations")?.loadError).toMatch(/app-associations\.json/);
  expect((await patch({ ".md": "editor" })).status).toBe(400);
});

// ── events (086) ──────────────────────────────────────────────────────────────
// The same namespace's `events` map: an exact type or a namespace → one app (or
// `@file`), chosen only from apps with a handler covering it.

const patchEvents = (events: unknown) =>
  PATCH(new NextRequest("http://bos/api/config", { method: "PATCH", body: JSON.stringify({ namespace: "app-associations", values: { events } }) }));
const storedEvents = async () => (await readNamespace("app-associations")).events;

test.describe("event associations", () => {
  test.beforeEach(async () => {
    await env.install("studio", "Studio", [], { eventHandlers: [{ id: "sh", type: "com.test.assoc.*", displayName: "Open it" }] });
    await env.install("asker", "Asker", [], { eventHandlers: [{ id: "ask", type: "*", displayName: "Ask" }] });
    await env.install("emitter", "Emitter", [], { emits: [{ type: "com.test.report.written", displayName: "A report was written", file: "path" }, { type: "com.test.assoc.done", displayName: "Done" }] });
  });

  test("an app with a handler covering the key is saved — for an exact type and for a namespace", async () => {
    const res = await patchEvents({ "com.test.assoc.*": "studio", "com.test.assoc.done": "asker" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedEvents()).toEqual({ "com.test.assoc.*": "studio", "com.test.assoc.done": "asker" });
  });

  test("an app with no handler for the key is refused, naming both", async () => {
    const res = await patchEvents({ "com.test.other.thing": "studio" });
    expect(res.status).toBe(400);
    expect(await error(res)).toMatch(/Studio has no handler for com\.test\.other\.thing/);
  });

  test("an app that is not installed is refused", async () => {
    expect(await error(await patchEvents({ "com.test.assoc.done": "ghost" }))).toMatch(/"ghost" is not installed/);
  });

  test("a key must be an event type or a namespace — not everything, not a file type", async () => {
    expect(await error(await patchEvents({ "*": "asker" }))).toMatch(/"\*" is not an event type/);
    expect(await error(await patchEvents({ ".md": "asker" }))).toMatch(/".md" is not an event type/);
  });

  test("@file is for a type that refers to a file — and for a namespace only if one under it does", async () => {
    expect((await patchEvents({ "com.test.report.written": "@file" })).status).toBe(200);
    expect(await storedEvents()).toEqual({ "com.test.report.written": "@file" });
    expect((await patchEvents({ "com.test.report.*": "@file" })).status).toBe(200);
    const refused = await patchEvents({ "com.test.assoc.done": "@file" });
    expect(refused.status).toBe(400);
    expect(await error(refused)).toMatch(/@file cannot be set for com\.test\.assoc\.done/);
    expect(await error(await patchEvents({ "com.test.assoc.*": "@file" }))).toMatch(/@file cannot be set for com\.test\.assoc\.\*/);
  });

  test("saving events leaves the file associations alone, and the other way round", async () => {
    await patch({ ".md": "editor" });
    await patchEvents({ "com.test.assoc.*": "studio" });
    expect(await stored()).toEqual({ ".md": "editor" });
    await patch({ ".md": "editor", ".txt": "editor" });
    expect(await storedEvents()).toEqual({ "com.test.assoc.*": "studio" });
  });

  test("an entry already saved whose app is since gone does not block changing the others", async () => {
    await patchEvents({ "com.test.assoc.*": "studio" });
    await removeAppSymlink("studio");
    const res = await patchEvents({ "com.test.assoc.*": "studio", "com.test.assoc.done": "asker" });
    expect(res.status).toBe(200);
    expect(await storedEvents()).toEqual({ "com.test.assoc.*": "studio", "com.test.assoc.done": "asker" });
  });
});
