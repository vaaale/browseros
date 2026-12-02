// The app page inlines the app's storage from THE store — not from a second
// reader of its own (spec 057 FR-013a, FR-023; design §3.7).
//
//   npm run test:unit -- tests/apps/app-route-storage-snapshot.test.ts
//
// src/app/apps/[...slug]/route.ts inlines the app's key/value snapshot so the
// SDK's localStorage shim can hydrate synchronously. It read
// `dataDir()/app-storage/<id>.json` itself — a second copy of the store's read,
// outside its queue — and answered ANY failure with an empty snapshot. With the
// store moved into canonical data, that copy hydrated every app from the wrong
// file in a preview; and an empty snapshot for a damaged store is the plausible
// value that lets the app's next write erase it.
//
// And only for an app GRANTED `storage`. The route inlined the snapshot into
// every app's page, granted or not: an app the user never let near its storage
// (or whose grant was taken back) was handed everything stored under its id on
// every load — a grant the broker refuses, given away by the page itself.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem } from "./_item-fixture";
import { appStorage } from "../../src/lib/apps/app-storage";
import { writeFileAtomic } from "../../src/os/atomic-write";
import { writeCapabilities } from "../../src/system/items/capabilities";
import { GET } from "../../src/app/apps/[...slug]/route";

let env: ReturnType<typeof useTestDataDir>;
let previousDataDir: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("app-route-storage");
  previousDataDir = process.env.BOS_DATA_DIR;
});
test.afterEach(async () => {
  process.env.BOS_DATA_DIR = previousDataDir;
  await env.cleanup();
});

const page = (id: string, rel: string[] = []) => GET(new Request(`http://t/apps/${id}/`), { params: Promise.resolve({ slug: [id, ...rel] }) });

test("in a preview, the page inlines what the app stored in canonical data", async () => {
  const id = "snapshot-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html><html><head></head><body>x</body></html>" } });
  await appStorage(id)!.set("theme", "dark");
  // The preview process: its own data dir is a clone (the item link comes with it).
  const clone = env.sibling("clone");
  mkdirSync(join(clone, "system"), { recursive: true });
  const { symlinkSync, readlinkSync } = await import("fs");
  symlinkSync(readlinkSync(join(env.dir, "system", id)), join(clone, "system", id));
  process.env.BOS_DATA_DIR = clone;
  await writeCapabilities(id, ["storage"]);

  const res = await page(id);

  expect(res.status).toBe(200);
  expect(await res.text()).toContain(`window.__bos_storage_snapshot={"theme":"dark"}`);
});

test("a damaged store fails the page with the cause, instead of an empty snapshot the app would write over", async () => {
  const id = "damaged-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html><html><head></head></html>" } });
  await writeCapabilities(id, ["storage"]);
  await writeFileAtomic(join(env.dir, "app-data", id, "storage.json"), '{"half":');

  const res = await page(id);

  expect(res.status).toBe(500);
  expect(await res.text()).toContain("storage.json");
});

test("a file the app does not have is still a 404", async () => {
  const id = "plain-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html>" } });
  expect((await page(id, ["missing.png"])).status).toBe(404);
});

test("an app not granted storage is not handed its stored values in its page", async () => {
  const id = "ungranted-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html><html><head></head><body>x</body></html>" } });
  await appStorage(id)!.set("token", "secret-value");
  await writeCapabilities(id, ["notify"]);

  const res = await page(id);

  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).not.toContain("secret-value");
  expect(html).not.toContain("window.__bos_storage_snapshot=");
});

test("an app granted nothing at all is not handed them either", async () => {
  const id = "never-granted-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html><html><head></head><body>x</body></html>" } });
  await appStorage(id)!.set("token", "secret-value");

  expect(await (await page(id)).text()).not.toContain("secret-value");
});

// The snapshot is data the app (or anything that writes its storage) chose, so
// it reaches the inline script through the one serialiser that keeps it data
// (src/lib/http/html.ts) — a value holding `</script><script>` must not open a
// script of its own in the app's page.
test("a stored value that would end the script stays inside the snapshot", async () => {
  const id = "breakout-app";
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html><html><head></head><body>x</body></html>" } });
  await writeCapabilities(id, ["storage"]);
  const value = "</script><script>alert(1)</script><!-- ";
  await appStorage(id)!.set("note", value);

  const html = await (await page(id)).text();

  expect(html).not.toContain("<script>alert(1)");
  const literal = html.match(/window\.__bos_storage_snapshot=(\{.*?\});<\/script>/)?.[1];
  expect(literal, "the snapshot is one literal, ended by the page's own </script>").toBeTruthy();
  expect(JSON.parse(literal!)).toEqual({ note: value });
});
