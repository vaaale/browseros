// 086 ADR-1: the shared-mime-info database as BOS reads it — the compiled files
// `update-mime-database` writes. Hand-made fixtures (tests/mime/_fixture.ts).
//
//   npm run test:unit -- tests/mime/database.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { ancestorsOf, canonicalMime, loadMimeDatabase, MimeDatabaseMissing } from "../../src/lib/mime/database";
import { BASIC, makeMimeDb } from "./_fixture";

let db: ReturnType<typeof makeMimeDb>;
test.beforeEach(() => {
  db = makeMimeDb(BASIC);
});
test.afterEach(() => db.remove());

test("ancestors: the subclass chain, then text/plain for a text type with no parent, ending at octet-stream", async () => {
  const d = await loadMimeDatabase(db.dir);
  expect(ancestorsOf(d, "text/x-python3")).toEqual(["text/x-python", "text/plain", "application/octet-stream"]);
  expect(ancestorsOf(d, "image/svg+xml")).toEqual(["application/xml", "text/plain", "application/octet-stream"]);
  // text/x-readme lists no parent in the database — every text/* type is still a text/plain.
  expect(ancestorsOf(d, "text/x-readme")).toEqual(["text/plain", "application/octet-stream"]);
  expect(ancestorsOf(d, "image/png")).toEqual(["application/octet-stream"]);
  expect(ancestorsOf(d, "application/octet-stream")).toEqual([]);
});

test("an alias is the type it names: canonicalised, and with the same ancestors", async () => {
  const d = await loadMimeDatabase(db.dir);
  expect(canonicalMime(d, "text/javascript")).toBe("application/javascript");
  expect(canonicalMime(d, "TEXT/Javascript")).toBe("application/javascript");
  expect(ancestorsOf(d, "text/javascript")).toEqual(ancestorsOf(d, "application/javascript"));
  expect(ancestorsOf(d, "image/x-png")).toEqual(["application/octet-stream"]);
});

test("no database: an error naming the package and the file that was expected", async () => {
  await expect(loadMimeDatabase("/nonexistent/mime")).rejects.toBeInstanceOf(MimeDatabaseMissing);
  await expect(loadMimeDatabase("/nonexistent/mime")).rejects.toThrow(/shared-mime-info[\s\S]*\/nonexistent\/mime\/globs2/);
});

test("a database missing one of its files is refused by name — never read as an empty one", async () => {
  const partial = makeMimeDb({});
  try {
    const { rmSync } = await import("fs");
    rmSync(join(partial.dir, "magic"));
    await expect(loadMimeDatabase(partial.dir)).rejects.toThrow(/magic/);
  } finally {
    partial.remove();
  }
});

test("a corrupt globs2 line is an error naming the file and the line", async () => {
  writeFileSync(join(db.dir, "globs2"), "50:text/plain:*.txt\nthis line has no colons\n");
  await expect(loadMimeDatabase(db.dir)).rejects.toThrow(/globs2.*line 2/s);
});
