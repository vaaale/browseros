// 086: the Content-Type BOS serves for a NAME — one function for the raw-file
// route, the installed apps' assets and a service's config page, so they cannot
// type the same file differently. A kind of text/plain is sent as UTF-8.
//
//   npm run test:unit -- tests/mime/content-type.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { contentTypeForName } from "../../src/lib/mime/content-type";
import { _resetMimeDatabaseForTests } from "../../src/lib/mime/database";
import { BASIC, makeMimeDb } from "./_fixture";

let db: ReturnType<typeof makeMimeDb>;
test.beforeEach(() => {
  db = makeMimeDb(BASIC);
  process.env.BOS_MIME_DIR = db.dir;
  _resetMimeDatabaseForTests();
});
test.afterEach(() => {
  delete process.env.BOS_MIME_DIR;
  _resetMimeDatabaseForTests();
  db.remove();
});

test("text — anything that is a kind of text/plain — is UTF-8", async () => {
  expect(await contentTypeForName("a.html")).toBe("text/html; charset=utf-8");
  expect(await contentTypeForName("a.md")).toBe("text/markdown; charset=utf-8");
  expect(await contentTypeForName("a.py")).toBe("text/x-python3; charset=utf-8");
  expect(await contentTypeForName("a.svg")).toBe("image/svg+xml; charset=utf-8");
});

test("binary is as the database names it, with no charset", async () => {
  expect(await contentTypeForName("a.png")).toBe("image/png");
  expect(await contentTypeForName("a.mp4")).toBe("video/mp4");
});

test("a name no rule knows is application/octet-stream — the browser downloads it", async () => {
  expect(await contentTypeForName("a.zzz")).toBe("application/octet-stream");
  expect(await contentTypeForName("mystery")).toBe("application/octet-stream");
});
