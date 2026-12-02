// 086: GET /api/associations/candidates — what a key IS and which apps may be
// chosen for it in Settings → Associations (only apps that declared it).
//
//   npm run test:unit -- tests/associations/candidates-route.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/associations/candidates/route";
import type { KeyCandidates } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(async () => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-candidates"));
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: ["render", "edit"] }]);
  await env.install("player", "Player", [{ type: "video/mp4", capabilities: ["render"] }]);
  await env.install("editonly", "Edit Only", [{ type: "text/markdown", capabilities: ["edit"] }]);
});
test.afterEach(() => env.cleanup());

const ask = (key: string) => GET(new NextRequest(`http://bos/api/associations/candidates?key=${encodeURIComponent(key)}`));
const ids = (c: KeyCandidates) => c.apps.map((a) => a.appId).sort();

test("an extension is the types it can be, and the apps that cover any of them", async () => {
  const c = (await (await ask(".log")).json()) as KeyCandidates;
  expect(c).toMatchObject({ key: ".log", kind: "extension" });
  expect(c.types.map((t) => t.mime)).toEqual(["text/x-log"]);
  expect(ids(c)).toEqual(["editor"]);
});

test("a type is covered by a broader declaration; an edit-only app is never offered", async () => {
  const c = (await (await ask("text/markdown")).json()) as KeyCandidates;
  expect(c.kind).toBe("type");
  expect(ids(c)).toEqual(["editor"]);
});

test("a family is covered by the family and by narrower types inside it — the built-in viewer declares video/*", async () => {
  expect(ids((await (await ask("video/*")).json()) as KeyCandidates)).toEqual(["html-viewer", "player"]);
});

test("a key nothing declared has no candidates — an empty list, not an error", async () => {
  const res = await ask("application/zip");
  expect(res.status).toBe(200);
  expect(((await res.json()) as KeyCandidates).apps).toEqual([]);
});

test("a key that is not one is refused, saying what a key is", async () => {
  const res = await ask("video/");
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/not a file type.*extension.*MIME type.*family/s);
});
